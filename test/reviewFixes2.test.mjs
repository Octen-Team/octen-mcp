/**
 * Findings from the targeted re-review of the first fix commit.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";
const { _setFetchForTests } = await import("../dist/http.js");
const { validateArgs } = await import("../dist/validate.js");
const { estimateCost } = await import("../dist/monitorPricing.js");
const { renderEvents } = await import("../dist/monitorRender.js");
const w = await import("../dist/monitorWrite.js");

const ctx = { apiKey: "k", transport: "http" };
const secret = randomBytes(32);
const textOf = (out) => out.content.map((c) => c.text).join("\n");
test.afterEach(() => _setFetchForTests());

function api(monitors, reply) {
  const calls = [];
  _setFetchForTests(async (_u, init) => {
    calls.push(init.method);
    if (init.method === "GET") return new Response(JSON.stringify({ code: 0, request_id: "r", data: { monitors, next_cursor: "" } }));
    return new Response(JSON.stringify({ code: 0, request_id: "r", ...(reply === undefined ? {} : { data: reply }) }));
  });
  return calls;
}

test("monitor_create requires a name", () => {
  assert.match(validateArgs(w.monitorCreateTool.inputSchema, { type: "topic", topic: { query: "q" } }), /Missing required parameter `name`/);
});

test("a different monitor created just before does not block a create", async () => {
  const other = { monitor_id: "mon_other", name: "[t] first", type: "topic", status: "active", query: "topic one", created_at: new Date().toISOString() };
  const calls = api([other], { monitor_id: "mon_2", name: "[t] second", type: "topic", status: "active", topic: { query: "topic two" } });
  const out = await w.handleMonitorCreate({ type: "topic", name: "[t] second", topic: { query: "topic two" } }, ctx);
  assert.notEqual(out.isError, true, textOf(out));
  assert.equal(calls.filter((m) => m === "POST").length, 1);
});

test("a write reply without its result is uncertain, not a success", async () => {
  const args = { type: "topic", name: "[t] x", topic: { query: "x" } };
  api([], undefined);
  const cr = await w.handleMonitorCreate(args, ctx);
  assert.equal(cr.isError, true);
  assert.match(textOf(cr), /may already have taken effect/);
  api([], {});
  const tr = await w.handleMonitorTrigger({ id: "mon_1" }, ctx);
  assert.equal(tr.isError, true);
  assert.doesNotMatch(textOf(tr), /undefined/);
  api([], { status: "paused" });
  const up = await w.handleMonitorUpdate({ id: "mon_1", status: "paused" }, ctx);
  assert.equal(up.isError, true);
});

test("the create preview shows each field's description", async () => {
  api([], {});
  const text = textOf(await w.handleMonitorPreview({ tool: "monitor_create", arguments: {
    type: "page", name: "[t] p", page: { urls: ["https://example.com/"], output_schema: [{ field_name: "price", field_type: "number", field_desc: "Monthly price of the Pro plan" }] },
  } }, ctx, secret));
  assert.match(text, /Monthly price of the Pro plan/);
});

test("per-run cost keeps three decimals", () => {
  assert.match(estimateCost({ type: "page", urls: 8, schedule: { cron: "0 9 * * *" } }), /\$0\.024 per run/);
});

test("events show when they were detected and which run found them", () => {
  const text = renderEvents({ events: [{ change_status: "new", title: "T", detected_at: "2026-12-02T09:00:00Z", run_id: "run_7" }], next_cursor: "" });
  assert.match(text, /2026-12-02T09:00:00Z/);
  assert.match(text, /run_7/);
});
