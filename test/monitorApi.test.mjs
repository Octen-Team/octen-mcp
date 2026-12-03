/**
 * The Monitor API wrapper: envelope errors with a hint, outages, uncertain
 * writes, secret stripping and path-segment encoding.
 */
import test from "node:test";
import assert from "node:assert/strict";

process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";
const { _setFetchForTests } = await import("../dist/http.js");
const { monitorCall, stripSecrets, encodeId, MONITOR_HINTS } = await import("../dist/monitorApi.js");

const ctx = { apiKey: "k", transport: "http" };
const json = (body, status = 200) => () => new Response(JSON.stringify(body), { status });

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

test.afterEach(() => _setFetchForTests());

test("an envelope error carries code, msg, request id and the hint for that code", async () => {
  script(json({ code: 409103, msg: "Monitor is paused", request_id: "r" }, 409));
  const out = await monitorCall(ctx, { method: "POST", path: "/monitors/m/trigger", write: true, label: "Octen Monitor" });
  assert.equal(out.ok, false);
  assert.match(out.text, /code=409103/);
  assert.match(out.text, /request_id=r/);
  assert.ok(out.text.includes(MONITOR_HINTS[409103]));
});

test("every code in the spec table has a hint", () => {
  for (const code of [400104, 400101, 400107, 403, 404101, 404102, 409101, 409102, 409103, 429101]) {
    assert.equal(typeof MONITOR_HINTS[code], "string", `hint for ${code}`);
  }
});

test("a 2xx body that is not an Octen envelope is an outage, not an empty result", async () => {
  script(json({ hello: "world" }));
  const out = await monitorCall(ctx, { method: "GET", path: "/monitors", write: false, label: "Octen Monitor" });
  assert.equal(out.ok, false);
  assert.match(out.text, /not an Octen response/);
});

test("an uncertain write says how to check and does not claim failure", async () => {
  script(Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }));
  const out = await monitorCall(ctx, {
    method: "POST", path: "/monitors", body: {}, write: true, label: "Octen Monitor",
    check: "Check with monitor_list before trying again.",
  });
  assert.equal(out.ok, false);
  assert.equal(out.uncertain, true);
  assert.match(out.text, /Check with monitor_list before trying again\./);
  assert.match(out.text, /may (already )?have/);
});

test("stripSecrets removes webhook.secret at any depth", () => {
  const out = stripSecrets({ data: { webhook: { url: "u", secret: "s" } }, list: [{ webhook: { secret: "x" }, a: 1 }] });
  assert.deepEqual(out, { data: { webhook: { url: "u" } }, list: [{ webhook: {}, a: 1 }] });
});

test("a successful result has its secrets stripped", async () => {
  script(json({ code: 0, request_id: "r", data: { monitor_id: "m", webhook: { url: "u", secret: "s" } } }));
  const out = await monitorCall(ctx, { method: "GET", path: "/monitors/m", write: false, label: "Octen Monitor" });
  assert.equal(out.ok, true);
  assert.equal(JSON.stringify(out.data).includes("secret"), false);
});

test("ids are encoded as one path segment", async () => {
  const calls = script(json({ code: 0, request_id: "r", data: {} }));
  await monitorCall(ctx, { method: "GET", path: `/monitors/${encodeId("mon_1/../x")}`, write: false, label: "Octen Monitor" });
  assert.match(calls[0].url, /\/monitors\/mon_1%2F\.\.%2Fx$/);
});

test("a missing key is reported before any request", async () => {
  const calls = script();
  const out = await monitorCall({ apiKey: undefined, transport: "http" }, { method: "GET", path: "/monitors", write: false, label: "Octen Monitor" });
  assert.equal(out.ok, false);
  assert.match(out.text, /No API key/);
  assert.equal(calls.length, 0);
});
