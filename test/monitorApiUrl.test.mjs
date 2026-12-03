/**
 * OCTEN_MONITOR_API_URL: monitor calls go there, every other call stays on OCTEN_API_URL.
 * A hosted deployment that reaches the API over cluster-internal services needs both,
 * because /monitors is served by a different service than the search endpoints.
 */
import test from "node:test";
import assert from "node:assert/strict";

process.env.OCTEN_API_KEY = "k";
process.env.OCTEN_API_URL = "http://gateway.internal";
process.env.OCTEN_MONITOR_API_URL = "http://monitor.internal/";
const { _setFetchForTests, requestJson } = await import("../dist/http.js");
const { monitorCall } = await import("../dist/monitorApi.js");

const seen = [];
let reply = { code: 0, request_id: "r", data: { monitors: [], next_cursor: "" } };
_setFetchForTests(async (url) => {
  seen.push(String(url));
  return new Response(JSON.stringify(reply));
});

test("monitor calls use OCTEN_MONITOR_API_URL and other calls keep OCTEN_API_URL", async () => {
  await monitorCall(undefined, { method: "GET", path: "/monitors", write: false, label: "Octen Monitor" });
  await monitorCall(undefined, { method: "DELETE", path: "/monitors/mon_1", write: true, label: "Octen Monitor" });
  await requestJson({ apiKey: "k", method: "POST", path: "/search", body: {}, label: "Octen Search", defaultTimeoutSec: 5, retry: "read" });
  // The trailing slash in the setting does not double the path separator.
  assert.deepEqual(seen, ["http://monitor.internal/monitors", "http://monitor.internal/monitors/mon_1", "http://gateway.internal/search"]);
});

test("a reply that is not Octen's names the setting that routed the monitor call", async () => {
  reply = { hello: "not octen" };
  const out = await monitorCall(undefined, { method: "GET", path: "/monitors", write: false, label: "Octen Monitor" });
  reply = { code: 0, request_id: "r", data: { monitors: [], next_cursor: "" } };
  assert.equal(out.ok, false);
  assert.match(out.text, /OCTEN_MONITOR_API_URL/);
});

test("a 404 that is not Octen's, JSON or HTML, points at the monitor URL setting; an Octen 404 does not", async () => {
  const call = () => monitorCall(undefined, { method: "GET", path: "/monitors", write: false, label: "Octen Monitor" });
  for (const [body, type] of [[JSON.stringify({ error: "not found" }), "application/json"], ["<html><body>404 page not found</body></html>", "text/html"]]) {
    _setFetchForTests(async () => new Response(body, { status: 404, headers: { "Content-Type": type } }));
    const out = await call();
    assert.equal(out.ok, false);
    assert.match(out.text, /OCTEN_MONITOR_API_URL/, type);
  }
  _setFetchForTests(async () => new Response(JSON.stringify({ code: 404101, msg: "Monitor not found", request_id: "r" }), { status: 404 }));
  const octen = await call();
  assert.doesNotMatch(octen.text, /OCTEN_MONITOR_API_URL/);
  assert.match(octen.text, /404101/);
});

test("a 404 whose body cannot be read gets the transport diagnosis, not the routing hint", async () => {
  _setFetchForTests(async () => new Response(new ReadableStream({ start(c) { c.error(new Error("socket hang up")); } }), { status: 404 }));
  const out = await monitorCall(undefined, { method: "GET", path: "/monitors", write: false, label: "Octen Monitor" });
  assert.equal(out.ok, false);
  assert.doesNotMatch(out.text, /OCTEN_MONITOR_API_URL/);
});
