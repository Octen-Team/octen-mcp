/**
 * OCTEN_MONITOR_API_URL: monitor calls go there, every other call stays on OCTEN_API_URL.
 * A hosted deployment that reaches the API over cluster-internal services needs both,
 * because /monitors is served by a different service than the search endpoints.
 */
import test from "node:test";
import assert from "node:assert/strict";

process.env.OCTEN_API_KEY = "k";
process.env.OCTEN_API_URL = "http://gateway.internal";
process.env.OCTEN_MONITOR_API_URL = "http://monitor.internal";
const { _setFetchForTests, requestJson } = await import("../dist/http.js");
const { monitorCall } = await import("../dist/monitorApi.js");

const seen = [];
_setFetchForTests(async (url) => {
  seen.push(new URL(String(url)).origin);
  return new Response(JSON.stringify({ code: 0, request_id: "r", data: { monitors: [], next_cursor: "" } }));
});

test("monitor calls use OCTEN_MONITOR_API_URL and other calls keep OCTEN_API_URL", async () => {
  await monitorCall(undefined, { method: "GET", path: "/monitors", write: false, label: "Octen Monitor" });
  await monitorCall(undefined, { method: "DELETE", path: "/monitors/mon_1", write: true, label: "Octen Monitor" });
  await requestJson({ apiKey: "k", method: "POST", path: "/search", body: {}, label: "Octen Search", defaultTimeoutSec: 5, retry: "read" });
  assert.deepEqual(seen, ["http://monitor.internal", "http://monitor.internal", "http://gateway.internal"]);
});
