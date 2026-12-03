/** Without OCTEN_MONITOR_API_URL (or with it empty), monitor calls use OCTEN_API_URL as before. */
import test from "node:test";
import assert from "node:assert/strict";

process.env.OCTEN_API_KEY = "k";
process.env.OCTEN_API_URL = "http://gateway.internal";
process.env.OCTEN_MONITOR_API_URL = "";
const { _setFetchForTests } = await import("../dist/http.js");
const { monitorCall } = await import("../dist/monitorApi.js");

test("an empty OCTEN_MONITOR_API_URL falls back to OCTEN_API_URL", async () => {
  const seen = [];
  _setFetchForTests(async (url) => {
    seen.push(new URL(String(url)).origin);
    return new Response(JSON.stringify({ code: 0, request_id: "r", data: { monitors: [], next_cursor: "" } }));
  });
  await monitorCall(undefined, { method: "GET", path: "/monitors", write: false, label: "Octen Monitor" });
  assert.deepEqual(seen, ["http://gateway.internal"]);
});
