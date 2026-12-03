/**
 * Findings from the full review of b3a5cbd.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";
const { _setFetchForTests } = await import("../dist/http.js");
const { validateArgs } = await import("../dist/validate.js");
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

test("a delete preview refuses a record without the monitor's settings and issues no token", async () => {
  serve({ monitor_id: "mon_1" });
  const out = await w.handleMonitorPreview({ tool: "monitor_delete", arguments: { id: "mon_1" } }, ctx, secret);
  assert.equal(out.isError, true);
  assert.doesNotMatch(textOf(out), /confirm_token/);
});

test("page URLs with and without the root slash before a query match; query case is kept", () => {
  assert.equal(w.normalizeUrl("https://Example.com?plan=pro"), w.normalizeUrl("http://example.com/?plan=pro"));
  assert.notEqual(w.normalizeUrl("https://example.com/?plan=Pro"), w.normalizeUrl("https://example.com/?plan=pro"));
  assert.equal(w.normalizeUrl("https://example.com/a/"), w.normalizeUrl("https://example.com/a"));
});

test("monitor_run can return more of the stored full content than the event list", async () => {
  const body = { run_id: "run_1", status: "completed", items: [{ change_status: "new", title: "T", full_content: "y".repeat(9000) }] };
  serve(body);
  const short = textOf(await r.handleMonitorRun({ id: "mon_1", run_id: "run_1" }, ctx));
  assert.match(short, /truncated/);
  serve(body);
  const long = textOf(await r.handleMonitorRun({ id: "mon_1", run_id: "run_1", max_chars: 10000 }, ctx));
  assert.doesNotMatch(long, /truncated/);
  assert.match(long, /y{9000}/);
  assert.match(validateArgs(r.monitorRunTool.inputSchema, { id: "x", run_id: "y", max_chars: 100001 }), /at most 100000/);
});
