/**
 * monitor_update / monitor_delete behind the preview, the pause exemption,
 * and monitor_trigger.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";
const { _setFetchForTests } = await import("../dist/http.js");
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
const preview = (tool, a) => w.handleMonitorPreview({ tool, arguments: a }, ctx, secret);
const tokenOf = (out) => textOf(out).match(/confirm_token: (\S+)/)[1];

test.afterEach(() => _setFetchForTests());

test("pausing alone needs no token", async () => {
  const calls = api({ reply: { ...topicMon, status: "paused" } });
  const out = await w.handleMonitorUpdate({ id: "mon_t", status: "paused" }, ctx, secret);
  assert.notEqual(out.isError, true, textOf(out));
  assert.deepEqual(writes(calls), [{ method: "PATCH", path: "/monitors/mon_t", body: { status: "paused" } }]);
});

test("pausing together with another change, and resuming, need a token", async () => {
  const calls = api();
  assert.equal((await w.handleMonitorUpdate({ id: "mon_t", status: "paused", name: "x" }, ctx, secret)).isError, true);
  assert.equal((await w.handleMonitorUpdate({ id: "mon_t", status: "active" }, ctx, secret)).isError, true);
  assert.equal(writes(calls).length, 0);
});

test("the update preview shows each change, whole-list replacement, baseline effect and cost, without writing", async () => {
  const calls = api({ current: pageMon });
  const out = await preview("monitor_update", {
    id: "mon_p", condition: "price drops by 10%", page: { urls: ["https://example.com/a", "https://example.com/b"] },
    email: { to: ["a@example.com"] },
  });
  const text = textOf(out);
  assert.notEqual(out.isError, true, text);
  assert.equal(writes(calls).length, 0);
  assert.ok(text.startsWith("Not changed yet."));
  assert.match(text, /condition: "price drops" → "price drops by 10%"/);
  assert.match(text, /page\.urls[^\n]*replaced as a whole/);
  assert.match(text, /email\.to[^\n]*replaced as a whole/);
  assert.match(text, /new baseline/);
  assert.match(text, /about \d+ runs per 30 days/);
  assert.match(text, /confirm_token: \S+/);
});

test("changing a topic query warns that results already reported may be reported again", async () => {
  api({ current: topicMon });
  const text = textOf(await preview("monitor_update", { id: "mon_t", topic: { query: "sodium batteries" } }));
  assert.match(text, /clears the results found so far/);
});

test("a confirmed update maps clear to nulls and sends one PATCH", async () => {
  api({ current: topicMon });
  const a = { id: "mon_t", name: "renamed", clear: ["condition", "email"] };
  const token = tokenOf(await preview("monitor_update", a));
  const calls = api({ current: topicMon, reply: { ...topicMon, name: "renamed" } });
  const out = await w.handleMonitorUpdate({ ...a, confirm_token: token }, ctx, secret);
  assert.notEqual(out.isError, true, textOf(out));
  assert.deepEqual(writes(calls), [{ method: "PATCH", path: "/monitors/mon_t", body: { name: "renamed", condition: null, email: null } }]);
});

test("an update is refused when the monitor changed after the preview", async () => {
  api({ current: topicMon });
  const a = { id: "mon_t", name: "renamed" };
  const token = tokenOf(await preview("monitor_update", a));
  const calls = api({ current: { ...topicMon, condition: "someone else changed this" } });
  const out = await w.handleMonitorUpdate({ ...a, confirm_token: token }, ctx, secret);
  assert.equal(out.isError, true);
  assert.match(textOf(out), /changed since the preview/);
  assert.equal(writes(calls).length, 0);
});

test("a 409102 on the PATCH says to read again and preview again", async () => {
  api({ current: topicMon });
  const a = { id: "mon_t", name: "renamed" };
  const token = tokenOf(await preview("monitor_update", a));
  api({ current: topicMon, writeError: () => fail(409102, "Conflict", 409) });
  const text = textOf(await w.handleMonitorUpdate({ ...a, confirm_token: token }, ctx, secret));
  assert.match(text, /monitor_get/);
  assert.match(text, /preview the change again/);
});

test("the delete preview says it stops the runs and can't be undone, and says nothing about events", async () => {
  const calls = api({ current: topicMon });
  const text = textOf(await preview("monitor_delete", { id: "mon_t" }));
  assert.ok(text.startsWith("Not deleted yet."));
  assert.match(text, /stops its runs/);
  assert.match(text, /can't be undone/);
  assert.doesNotMatch(text, /events? (are|will be) (deleted|kept)/i);
  assert.equal(writes(calls).length, 0);
});

test("a confirmed delete reads, then sends one DELETE", async () => {
  api({ current: topicMon });
  const token = tokenOf(await preview("monitor_delete", { id: "mon_t" }));
  const calls = api({ current: topicMon, reply: { monitor_id: "mon_t", status: "deleted" } });
  const out = await w.handleMonitorDelete({ id: "mon_t", confirm_token: token }, ctx, secret);
  assert.notEqual(out.isError, true, textOf(out));
  assert.deepEqual(calls.map((c) => c.method), ["GET", "DELETE"]);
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

test("monitor_trigger posts once and reports the run id", async () => {
  const calls = api({ reply: { run_id: "run_9", monitor_id: "mon_t" } });
  const text = textOf(await w.handleMonitorTrigger({ id: "mon_t" }, ctx));
  assert.deepEqual(writes(calls), [{ method: "POST", path: "/monitors/mon_t/trigger", body: undefined }]);
  assert.match(text, /run_9/);
});

test("monitor_trigger passes on the 409103 and 429101 hints", async () => {
  api({ writeError: () => fail(409103, "Monitor is paused", 409) });
  assert.match(textOf(await w.handleMonitorTrigger({ id: "mon_t" }, ctx)), /resume it first/);
  api({ writeError: () => fail(429101, "Too frequent", 429) });
  assert.match(textOf(await w.handleMonitorTrigger({ id: "mon_t" }, ctx)), /3 seconds/);
});

test("an uncertain trigger says to look for a new manual run", async () => {
  _setFetchForTests(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }); });
  assert.match(textOf(await w.handleMonitorTrigger({ id: "mon_t" }, ctx)), /look for a new manual run with monitor_runs/);
});

test("annotations follow the spec table", () => {
  const pick = ({ readOnlyHint, destructiveHint, idempotentHint, openWorldHint }) => ({ readOnlyHint, destructiveHint, idempotentHint, openWorldHint });
  assert.deepEqual(pick(w.monitorUpdateTool.annotations), { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
  assert.deepEqual(pick(w.monitorDeleteTool.annotations), { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
  assert.deepEqual(pick(w.monitorTriggerTool.annotations), { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
});
