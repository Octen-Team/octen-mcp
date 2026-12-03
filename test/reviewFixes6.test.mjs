/**
 * Findings from the targeted review of 0aa2f0a. Item fields follow the Get Monitor Run and
 * List Monitor Events docs (also declared in octen-py octen/models/monitor.py MonitorItem).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";
const { _setFetchForTests } = await import("../dist/http.js");
const w = await import("../dist/monitorWrite.js");
const r = await import("../dist/monitorTools.js");

const ctx = { apiKey: "k", transport: "http" };
const secret = randomBytes(32);
const textOf = (out) => out.content.map((c) => c.text).join("\n");
test.afterEach(() => _setFetchForTests());

function serve(data) {
  const calls = [];
  _setFetchForTests(async (u, init) => {
    calls.push(init.method);
    return new Response(JSON.stringify({ code: 0, request_id: "r", data }));
  });
  return calls;
}

test("events show content_preview", async () => {
  serve({ events: [{ change_status: "changed", url: "https://example.com/a", content_preview: "Price is now $99 for the base plan" }], next_cursor: "" });
  assert.match(textOf(await r.handleMonitorEvents({ id: "mon_1" }, ctx)), /Price is now \$99 for the base plan/);
});

test("run items show why they were filtered or failed", async () => {
  serve({ run_id: "run_1", status: "completed", items: [
    { url: "https://example.com/blocked", change_status: "failed", error: { code: "blocked", message: "robots.txt disallows" } },
    { url: "https://example.com/skip", change_status: "unchanged", filtered: "condition_not_met" },
  ] });
  const text = textOf(await r.handleMonitorRun({ id: "mon_1", run_id: "run_1" }, ctx));
  assert.match(text, /robots\.txt disallows/);
  assert.match(text, /filtered: condition_not_met/);
});

test("a delete preview refuses a record without status or schedule", async () => {
  const base = { monitor_id: "mon_1", name: "n", type: "topic", topic: { query: "q" } };
  for (const m of [{ ...base, schedule: { interval: "1d" } }, { ...base, status: "active" }]) {
    const calls = serve(m);
    const out = await w.handleMonitorPreview({ tool: "monitor_delete", arguments: { id: "mon_1" } }, ctx, secret);
    assert.equal(out.isError, true, JSON.stringify(m));
    assert.doesNotMatch(textOf(out), /confirm_token/);
    assert.deepEqual(calls, ["GET"]);
  }
});

test("a create preview refuses an interval outside the documented ranges", async () => {
  serve({ monitors: [], next_cursor: "" });
  for (const interval of ["1m", "60m", "101h", "31d"]) {
    const out = await w.handleMonitorPreview({ tool: "monitor_create",
      arguments: { type: "topic", name: "n", topic: { query: "q" }, schedule: { interval } } }, ctx, secret);
    assert.equal(out.isError, true, interval);
    assert.match(textOf(out), /5m-59m, 1h-100h or 1d-30d/);
  }
  for (const interval of ["5m", "59m", "100h", "30d"]) {
    const out = await w.handleMonitorPreview({ tool: "monitor_create",
      arguments: { type: "topic", name: "n", topic: { query: "q" }, schedule: { interval } } }, ctx, secret);
    assert.notEqual(out.isError, true, `${interval}: ${textOf(out)}`);
  }
});

test("an update preview refuses an unsupported interval before reading the monitor", async () => {
  const calls = serve({});
  const out = await w.handleMonitorPreview({ tool: "monitor_update", arguments: { id: "mon_1", schedule: { interval: "2m" } } }, ctx, secret);
  assert.equal(out.isError, true);
  assert.match(textOf(out), /5m-59m, 1h-100h or 1d-30d/);
  assert.deepEqual(calls, []);
});
