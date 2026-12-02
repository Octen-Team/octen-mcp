/**
 * `requestJson`: methods other than POST, query strings, and the write retry
 * mode, which must not resend a request that may already have reached the API.
 */
import test from "node:test";
import assert from "node:assert/strict";

process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";
const { requestJson, _setFetchForTests } = await import("../dist/http.js");

const netErr = (code) => Object.assign(new TypeError("fetch failed"), { cause: { code } });
const ok = () => new Response(JSON.stringify({ code: 0, request_id: "r", data: {} }), { status: 200 });

function script(...outcomes) {
  const calls = [];
  _setFetchForTests(async (url, init) => {
    calls.push({ url: String(url), init });
    const next = outcomes.shift();
    if (next instanceof Error) throw next;
    return next();
  });
  return calls;
}

const base = { path: "/monitors", label: "Octen Monitor", defaultTimeoutSec: 10, apiKey: "k" };

test.afterEach(() => _setFetchForTests());

test("GET sends no body, no Content-Type, and drops undefined query values", async () => {
  const calls = script(ok);
  await requestJson({ ...base, method: "GET", retry: "read", query: { limit: 5, cursor: undefined, name: "a b" } });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/monitors\?limit=5&name=a\+b$/);
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.body, undefined);
  assert.equal(calls[0].init.headers["Content-Type"], undefined);
});

for (const method of ["PATCH", "DELETE"]) {
  test(`${method} keeps the method and the identifying headers`, async () => {
    const calls = script(ok);
    await requestJson({ ...base, method, retry: "write", body: method === "PATCH" ? { name: "x" } : undefined });
    const h = calls[0].init.headers;
    assert.equal(calls[0].init.method, method);
    assert.equal(h["x-api-key"], "k");
    assert.equal(h["x-octen-source"], "mcp");
    assert.ok(h["x-request-id"]);
  });
}

test("a write is not resent after a connection reset, and is marked uncertain", async () => {
  const calls = script(netErr("ECONNRESET"), ok);
  await assert.rejects(
    requestJson({ ...base, method: "POST", retry: "write", body: {} }),
    (e) => e.uncertain === true,
  );
  assert.equal(calls.length, 1);
});

test("a write is retried once when the connection was refused before sending", async () => {
  const calls = script(netErr("ECONNREFUSED"), ok);
  const resp = await requestJson({ ...base, method: "POST", retry: "write", body: {} });
  assert.equal(resp.status, 200);
  assert.equal(calls.length, 2);
});

test("a write that times out is not resent and is marked uncertain", async () => {
  const calls = script(Object.assign(new Error("timed out"), { name: "TimeoutError" }), ok);
  await assert.rejects(
    requestJson({ ...base, method: "DELETE", retry: "write" }),
    (e) => e.uncertain === true,
  );
  assert.equal(calls.length, 1);
});

test("a read is still retried once after a connection reset", async () => {
  const calls = script(netErr("ECONNRESET"), ok);
  const resp = await requestJson({ ...base, method: "GET", retry: "read" });
  assert.equal(resp.status, 200);
  assert.equal(calls.length, 2);
});
