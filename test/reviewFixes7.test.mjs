/**
 * Findings from the review of 5625092. Both rules follow octen-py octen/models/monitor.py
 * (schedule takes interval or cron, not both; run items carry notified and delivered).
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

const both = { interval: "1h", cron: "0 9 * * *" };
const create = { type: "topic", name: "n", topic: { query: "q" }, schedule: both };

test("interval and cron together are refused by previews and writes before any request", async () => {
  for (const run of [
    () => w.handleMonitorPreview({ tool: "monitor_create", arguments: create }, ctx, secret),
    () => w.handleMonitorCreate(create, ctx),
    () => w.handleMonitorPreview({ tool: "monitor_update", arguments: { id: "mon_1", schedule: both } }, ctx, secret),
    () => w.handleMonitorUpdate({ id: "mon_1", schedule: both }, ctx),
  ]) {
    const calls = serve({ monitors: [], next_cursor: "" });
    const out = await run();
    assert.equal(out.isError, true);
    assert.match(textOf(out), /interval or cron, not both/);
    assert.deepEqual(calls, []);
  }
});

test("run items show whether they produced an event and whether it was delivered", async () => {
  serve({ run_id: "run_1", status: "completed", items: [
    { url: "https://example.com/a", change_status: "changed", notified: true, delivered: false },
    { url: "https://example.com/b", change_status: "changed", notified: false },
  ] });
  const text = textOf(await r.handleMonitorRun({ id: "mon_1", run_id: "run_1" }, ctx));
  assert.match(text, /example\.com\/a[\s\S]*event: yes, delivered: no/);
  assert.match(text, /example\.com\/b[\s\S]*event: no/);
});
