/**
 * monitor_update (no token), monitor_delete (preview + token + re-check) and monitor_trigger.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";
const { _setFetchForTests } = await import("../dist/http.js");
const { validateArgs } = await import("../dist/validate.js");
const w = await import("../dist/monitorWrite.js");

const secret = randomBytes(32);
const ctx = { apiKey: "k", transport: "http" };
const textOf = (out) => out.content.map((c) => c.text).join("\n");
const env = (data) => ({ code: 0, msg: "success", request_id: "r", data });
const fail = (code, msg, status) => new Response(JSON.stringify({ code, msg, request_id: "r" }), { status });

const topicMon = { monitor_id: "mon_t", name: "t", type: "topic", status: "active", topic: { query: "batteries" }, schedule: { interval: "1d" }, condition: null };
const pageMon = {
  monitor_id: "mon_p", name: "p", type: "page", status: "active", condition: "price drops",
  page: { urls: ["https://example.com/a"], output_schema: [{ field_name: "price", field_type: "number" }] }, schedule: { interval: "1d" },
};

/** Fake API: GET returns `current` (or the error), writes are recorded and answered with `reply`. */
function api({ current = topicMon, getError, reply, writeError } = {}) {
  const calls = [];
  _setFetchForTests(async (url, init) => {
    const u = new URL(String(url));
    calls.push({ method: init.method, path: u.pathname, body: init.body ? JSON.parse(init.body) : undefined });
    if (init.method === "GET") return getError ? getError() : new Response(JSON.stringify(env(current)));
    if (writeError) return writeError();
    return new Response(JSON.stringify(env(reply ?? current)));
  });
  return calls;
}
const writes = (calls) => calls.filter((c) => c.method !== "GET");
const preview = (tool, a, s = secret) => w.handleMonitorPreview({ tool, arguments: a }, ctx, s);
const tokenOf = (out) => textOf(out).match(/confirm_token: (\S+)/)[1];

test.afterEach(() => _setFetchForTests());

test("pause, resume and other changes need no token: one PATCH each", async () => {
  for (const [a, body] of [
    [{ id: "mon_t", status: "paused" }, { status: "paused" }],
    [{ id: "mon_t", status: "active" }, { status: "active" }],
    [{ id: "mon_t", name: "renamed", clear: ["condition", "email"] }, { name: "renamed", condition: null, email: null }],
  ]) {
    const calls = api({ reply: { ...topicMon, ...body } });
    const out = await w.handleMonitorUpdate(a, ctx);
    assert.notEqual(out.isError, true, textOf(out));
    assert.deepEqual(writes(calls), [{ method: "PATCH", path: "/monitors/mon_t", body }]);
  }
});

test("monitor_update takes no confirm_token", () => {
  assert.match(validateArgs(w.monitorUpdateTool.inputSchema, { id: "x", confirm_token: "t" }), /Unknown parameter `confirm_token`/);
});

test("the update result states replaced lists, the baseline effect and resuming", async () => {
  api({ reply: { ...pageMon, condition: "price drops by 10%" } });
  const text = textOf(await w.handleMonitorUpdate({ id: "mon_p", condition: "price drops by 10%", page: { urls: ["https://example.com/a", "https://example.com/b"] } }, ctx));
  assert.match(text, /page\.urls[^\n]*replaced as a whole/);
  assert.match(text, /new baseline/);
  api({ reply: { ...topicMon, topic: { query: "sodium" } } });
  assert.match(textOf(await w.handleMonitorUpdate({ id: "mon_t", topic: { query: "sodium" } }, ctx)), /clears the results found so far/);
  api({ reply: topicMon });
  assert.match(textOf(await w.handleMonitorUpdate({ id: "mon_t", status: "active" }, ctx)), /billed runs/);
});

test("the optional update preview shows the change and cost, writes nothing and issues no token", async () => {
  const calls = api({ current: pageMon });
  const out = await preview("monitor_update", { id: "mon_p", condition: "price drops by 10%", email: { to: ["a@example.com"] } }, null);
  const text = textOf(out);
  assert.notEqual(out.isError, true, text);
  assert.equal(writes(calls).length, 0);
  assert.match(text, /condition: "price drops" → "price drops by 10%"/);
  assert.match(text, /email\.to[^\n]*replaced as a whole/);
  assert.doesNotMatch(text, /confirm_token/);
});

test("setting a field and clearing it in one update is refused before any request", async () => {
  const calls = api();
  assert.equal((await w.handleMonitorUpdate({ id: "mon_t", email: { to: ["a@example.com"] }, clear: ["email"] }, ctx)).isError, true);
  assert.equal(calls.length, 0);
});

test("a 409102 on the PATCH says to read again", async () => {
  api({ writeError: () => fail(409102, "Conflict", 409) });
  assert.match(textOf(await w.handleMonitorUpdate({ id: "mon_t", name: "x" }, ctx)), /monitor_get/);
});

test("the delete preview ends with the stop wording and a token; nothing about events", async () => {
  const calls = api({ current: topicMon });
  const text = textOf(await preview("monitor_delete", { id: "mon_t" }));
  assert.ok(text.startsWith("Not deleted yet."));
  assert.match(text, /can't be undone/);
  assert.match(text, /confirm_token: \S+/);
  assert.match(text, /End your reply now/);
  assert.match(text, /asking to delete is not the confirmation/i);
  assert.doesNotMatch(text, /events? (are|will be) (deleted|kept)/i);
  assert.equal(writes(calls).length, 0);
});

test("monitor_delete without a token is refused and sends nothing", async () => {
  const calls = api();
  const out = await w.handleMonitorDelete({ id: "mon_t" }, ctx, secret);
  assert.equal(out.isError, true);
  assert.match(textOf(out), /monitor_preview/);
  assert.equal(calls.length, 0);
});

test("a confirmed delete reads, then sends one DELETE", async () => {
  api({ current: topicMon });
  const token = tokenOf(await preview("monitor_delete", { id: "mon_t" }));
  const calls = api({ current: topicMon, reply: { monitor_id: "mon_t", status: "deleted" } });
  const out = await w.handleMonitorDelete({ id: "mon_t", confirm_token: token }, ctx, secret);
  assert.notEqual(out.isError, true, textOf(out));
  assert.deepEqual(calls.map((c) => c.method), ["GET", "DELETE"]);
});

test("a delete is refused when the monitor changed after the preview", async () => {
  api({ current: topicMon });
  const token = tokenOf(await preview("monitor_delete", { id: "mon_t" }));
  const calls = api({ current: { ...topicMon, condition: "changed elsewhere" } });
  const out = await w.handleMonitorDelete({ id: "mon_t", confirm_token: token }, ctx, secret);
  assert.equal(out.isError, true);
  assert.match(textOf(out), /changed since the preview/);
  assert.equal(writes(calls).length, 0);
});

test("a delete whose monitor is already gone reports that, neither as success nor as failure", async () => {
  api({ current: topicMon });
  const token = tokenOf(await preview("monitor_delete", { id: "mon_t" }));
  const calls = api({ getError: () => fail(404101, "Monitor not found", 404) });
  const text = textOf(await w.handleMonitorDelete({ id: "mon_t", confirm_token: token }, ctx, secret));
  assert.match(text, /no longer exists/);
  assert.doesNotMatch(text, /^Deleted/);
  assert.equal(writes(calls).length, 0);
});

test("without a secret the delete preview and the delete refuse with the reason", async () => {
  const calls = api();
  assert.match(textOf(await preview("monitor_delete", { id: "mon_t" }, null)), /OCTEN_MCP_CONFIRM_SECRET|turned off/);
  assert.equal((await w.handleMonitorDelete({ id: "mon_t", confirm_token: "x" }, ctx, null)).isError, true);
  assert.equal(calls.length, 0);
});

test("monitor_trigger posts once and reports the run id", async () => {
  const calls = api({ reply: { run_id: "run_9", monitor_id: "mon_t" } });
  const text = textOf(await w.handleMonitorTrigger({ id: "mon_t" }, ctx));
  assert.deepEqual(writes(calls), [{ method: "POST", path: "/monitors/mon_t/trigger", body: undefined }]);
  assert.match(text, /run_9/);
});

test("monitor_trigger passes on the 409103 and 429101 hints", async () => {
  api({ writeError: () => fail(409103, "Monitor is paused", 409) });
  assert.match(textOf(await w.handleMonitorTrigger({ id: "mon_t" }, ctx)), /resume/i);
  api({ writeError: () => fail(429101, "Too frequent", 429) });
  assert.match(textOf(await w.handleMonitorTrigger({ id: "mon_t" }, ctx)), /3 seconds/);
});

test("an uncertain trigger says to look for a new manual run", async () => {
  _setFetchForTests(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }); });
  assert.match(textOf(await w.handleMonitorTrigger({ id: "mon_t" }, ctx)), /look for a new manual run with monitor_runs/);
});

test("annotations follow the spec table", () => {
  const pick = ({ readOnlyHint, destructiveHint, idempotentHint, openWorldHint }) => ({ readOnlyHint, destructiveHint, idempotentHint, openWorldHint });
  assert.deepEqual(pick(w.monitorUpdateTool.annotations), { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true });
  assert.deepEqual(pick(w.monitorDeleteTool.annotations), { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
  assert.deepEqual(pick(w.monitorTriggerTool.annotations), { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
});
