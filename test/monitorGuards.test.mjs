/**
 * Guards on writes found by the whole-branch review of 3fed771: token misuse at the handler,
 * empty ids and patches, uncertain-write wording, and read-only / toolsets at call time.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { startHttp } from "./helpers.mjs";

process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";
const { _setFetchForTests } = await import("../dist/http.js");
const { validateArgs } = await import("../dist/validate.js");
const { issueToken } = await import("../dist/confirm.js");
const { MONITOR_HINTS } = await import("../dist/monitorApi.js");
const { renderMonitor } = await import("../dist/monitorRender.js");
const w = await import("../dist/monitorWrite.js");
const r = await import("../dist/monitorTools.js");

const secret = randomBytes(32);
const ctx = { apiKey: "k", transport: "http" };
const textOf = (out) => out.content.map((c) => c.text).join("\n");
const env = (data) => ({ code: 0, msg: "success", request_id: "r", data });
const mon = (id, over = {}) => ({ monitor_id: id, name: "t", type: "topic", status: "active", topic: { query: "q" }, schedule: { interval: "1d" }, ...over });
test.afterEach(() => _setFetchForTests());

function api({ current = mon("mon_a"), reply, writeThrows } = {}) {
  const calls = [];
  _setFetchForTests(async (url, init) => {
    const u = new URL(String(url));
    calls.push(`${init.method} ${u.pathname}`);
    if (init.method !== "GET" && writeThrows) throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } });
    if (init.method === "GET" && u.pathname === "/monitors") return new Response(JSON.stringify(env({ monitors: [], next_cursor: "" })));
    return new Response(JSON.stringify(env(init.method === "GET" ? current : (reply ?? current))));
  });
  return calls;
}
const previewToken = async (id = "mon_a") => {
  api({ current: mon(id) });
  const out = await w.handleMonitorPreview({ tool: "monitor_delete", arguments: { id } }, ctx, secret);
  return textOf(out).match(/confirm_token: (\S+)/)[1];
};

test("a delete token does not work for another monitor, another key, after tampering or as garbage; nothing is sent", async () => {
  const token = await previewToken("mon_a");
  const flip = (i) => { const b = Buffer.from(token, "base64url"); b[i] ^= 1; return b.toString("base64url"); };
  for (const [a, c] of [
    [{ id: "mon_b", confirm_token: token }, ctx],
    [{ id: "mon_a", confirm_token: token }, { ...ctx, apiKey: "other-key" }],
    [{ id: "mon_a", confirm_token: flip(2) }, ctx], // expiry bytes
    [{ id: "mon_a", confirm_token: flip(7) }, ctx], // fingerprint bytes
    [{ id: "mon_a", confirm_token: "not-a-token" }, ctx],
  ]) {
    const calls = api();
    const out = await w.handleMonitorDelete(a, c, secret);
    assert.equal(out.isError, true, JSON.stringify(a));
    assert.match(textOf(out), /^Not done/);
    assert.deepEqual(calls, [], JSON.stringify(a));
  }
});

test("an expired delete token is refused at the handler", async () => {
  const { settingsFingerprint } = w;
  const { token } = issueToken({ secret, tool: "monitor_delete", args: { id: "mon_a" }, apiKey: "k",
    fingerprint: settingsFingerprint(mon("mon_a")), now: Date.now() - 11 * 60 * 1000 });
  const calls = api();
  const out = await w.handleMonitorDelete({ id: "mon_a", confirm_token: token }, ctx, secret);
  assert.equal(out.isError, true);
  assert.match(textOf(out), /expired/i);
  assert.deepEqual(calls, []);
});

test("a monitor without a name can still be previewed for deletion", async () => {
  api({ current: mon("mon_a", { name: null }) });
  const out = await w.handleMonitorPreview({ tool: "monitor_delete", arguments: { id: "mon_a" } }, ctx, secret);
  assert.notEqual(out.isError, true, textOf(out));
  assert.match(textOf(out), /confirm_token: \S+/);
});

test("empty ids and run ids are refused by every monitor tool's schema", () => {
  for (const t of [r.monitorGetTool, r.monitorRunsTool, r.monitorEventsTool, w.monitorUpdateTool, w.monitorDeleteTool, w.monitorTriggerTool]) {
    assert.match(validateArgs(t.inputSchema, { id: "" }) ?? "", /at least 1/, t.name);
  }
  assert.match(validateArgs(r.monitorRunTool.inputSchema, { id: "mon_a", run_id: "" }) ?? "", /at least 1/);
});

test("an update that changes nothing is refused before any request", async () => {
  for (const a of [{ id: "mon_a" }, { id: "mon_a", clear: [] }]) {
    const calls = api();
    const out = await w.handleMonitorUpdate(a, ctx);
    assert.equal(out.isError, true, JSON.stringify(a));
    assert.deepEqual(calls, []);
  }
});

test("a pause whose reply still says active is not reported as paused", async () => {
  api({ reply: mon("mon_a", { status: "active" }) });
  const out = await w.handleMonitorUpdate({ id: "mon_a", status: "paused" }, ctx);
  assert.equal(out.isError, true);
  assert.doesNotMatch(textOf(out), /^Paused/);
  assert.match(textOf(out), /monitor_get/);
});

test("an uncertain write starts with 'Outcome unknown'", async () => {
  api({ writeThrows: true });
  const out = await w.handleMonitorUpdate({ id: "mon_a", name: "x" }, ctx);
  assert.match(textOf(out), /^Outcome unknown/);
});

test("with allow_duplicate, create skips the duplicate scan and an uncertain reply does not promise a refusal", async () => {
  const calls = api({ writeThrows: true });
  const out = await w.handleMonitorCreate({ type: "topic", name: "t", topic: { query: "q" }, allow_duplicate: true }, ctx);
  assert.deepEqual(calls, ["POST /monitors"]);
  assert.match(textOf(out), /^Outcome unknown/);
  assert.doesNotMatch(textOf(out), /refused/);
});

test("hints match the tiered controls and the documented limit", () => {
  assert.doesNotMatch(MONITOR_HINTS[409103], /confirm/i);
  assert.match(MONITOR_HINTS[400101], /documented limit of 30/);
});

test("a webhook URL is shown by origin only", () => {
  const text = renderMonitor(mon("mon_a", { webhook: { url: "https://hooks.example.com/services/T000/B000/XXXX" } }));
  assert.match(text, /https:\/\/hooks\.example\.com/);
  assert.doesNotMatch(text, /XXXX/);
});

test("HTTP: read-only and toolsets refuse calls, not only listings", async () => {
  const srv = await startHttp({ OCTEN_MCP_CONFIRM_SECRET: "s".repeat(40), OCTEN_API_URL: "http://127.0.0.1:9" });
  const call = async (query, name, args) => {
    const res = await fetch(`http://127.0.0.1:${srv.port}/mcp${query}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "x-api-key": "k" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const t = await res.text();
    const line = t.split("\n").filter((l) => l.startsWith("data: ")).pop();
    return JSON.stringify(line ? JSON.parse(line.slice(6)) : JSON.parse(t));
  };
  try {
    for (const [q, name, args] of [
      ["?read_only=true", "monitor_preview", { tool: "monitor_delete", arguments: { id: "mon_a" } }],
      ["?read_only=true", "monitor_create", { type: "topic", name: "t", topic: { query: "q" } }],
      ["?read_only=true", "monitor_update", { id: "mon_a", status: "paused" }],
      ["?read_only=true", "monitor_trigger", { id: "mon_a" }],
      ["?toolsets=search", "monitor_list", {}],
      ["?toolsets=monitor", "search", { query: "q" }],
    ]) assert.match(await call(q, name, args), /not enabled for this connection/, `${q} ${name}`);
  } finally { srv.stop(); }
});
