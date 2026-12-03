/**
 * monitor_create (one call, server-side duplicate check) and its optional preview.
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
const mon = (id, over = {}) => ({ monitor_id: id, name: id, type: "topic", status: "active", query: "solid-state battery", ...over });

/** Fake API: `pages` are successive GET /monitors pages; POST /monitors returns `created`. */
function api({ pages = [[]], created = mon("mon_new", { name: "[t] battery" }) } = {}) {
  const calls = [];
  _setFetchForTests(async (url, init) => {
    const u = new URL(String(url));
    calls.push({ method: init.method, path: u.pathname, body: init.body ? JSON.parse(init.body) : undefined });
    if (init.method === "GET" && u.pathname === "/monitors") {
      const i = u.searchParams.get("cursor") ? Number(u.searchParams.get("cursor")) : 0;
      return new Response(JSON.stringify(env({ monitors: pages[i] ?? [], next_cursor: i + 1 < pages.length ? String(i + 1) : "" })));
    }
    if (init.method === "POST" && u.pathname === "/monitors") return new Response(JSON.stringify(env(created)));
    return new Response(JSON.stringify({ code: 404101, msg: "not found", request_id: "r" }), { status: 404 });
  });
  return calls;
}
const posts = (calls) => calls.filter((c) => c.method === "POST");

const args = { type: "topic", name: "[t] battery", topic: { query: "Solid-state battery " }, schedule: { interval: "1d" } };

test.afterEach(() => _setFetchForTests());

test("create is one call: it checks every page for duplicates, then posts the arguments", async () => {
  const calls = api({ pages: [[mon("mon_a", { query: "other" })], [mon("mon_b", { query: "another" })]] });
  const out = await w.handleMonitorCreate(args, ctx);
  const text = textOf(out);
  assert.notEqual(out.isError, true, text);
  assert.equal(calls.filter((c) => c.path === "/monitors" && c.method === "GET").length, 2);
  assert.equal(posts(calls).length, 1);
  assert.deepEqual(posts(calls)[0].body, args);
  assert.match(text, /^Created\./);
  assert.match(text, /\$0\.06/);
  assert.match(text, /first run (has )?started/i);
});

test("a monitor with the same topic, the same page or the same name blocks the create and is listed", async () => {
  for (const [existing, a] of [
    [mon("mon_dup"), args],
    [mon("mon_p", { type: "page", query: undefined, urls: ["https://example.com/a"] }), { type: "page", name: "[t] page", page: { urls: ["http://Example.com/a/"] } }],
    [mon("mon_n", { name: "[t] battery", query: "something else" }), args],
  ]) {
    const calls = api({ pages: [[existing]] });
    const out = await w.handleMonitorCreate(a, ctx);
    assert.equal(out.isError, true, existing.monitor_id);
    assert.match(textOf(out), new RegExp(existing.monitor_id));
    assert.match(textOf(out), /allow_duplicate/);
    assert.equal(posts(calls).length, 0);
  }
});

test("allow_duplicate creates anyway and is not sent to the API", async () => {
  const calls = api({ pages: [[mon("mon_dup")]] });
  const out = await w.handleMonitorCreate({ ...args, allow_duplicate: true }, ctx);
  assert.notEqual(out.isError, true, textOf(out));
  assert.deepEqual(posts(calls)[0].body, args);
});

test("with email, the result says the first run may email right away", async () => {
  api({ pages: [[]] });
  const out = await w.handleMonitorCreate({ ...args, email: { to: ["a@example.com"] } }, ctx);
  assert.match(textOf(out), /may (already )?(send|email)/i);
});

test("monitor_create takes no confirm_token and no webhook, and needs a name", () => {
  assert.match(validateArgs(w.monitorCreateTool.inputSchema, { ...args, confirm_token: "x" }), /Unknown parameter `confirm_token`/);
  assert.match(validateArgs(w.monitorCreateTool.inputSchema, { ...args, webhook: { url: "https://x" } }), /Unknown parameter `webhook`/);
  assert.match(validateArgs(w.monitorCreateTool.inputSchema, { type: "topic", topic: { query: "q" } }), /Missing required parameter `name`/);
});

test("the optional create preview writes nothing, issues no token and needs no secret", async () => {
  const calls = api({ pages: [[mon("mon_dup")]] });
  const out = await w.handleMonitorPreview({ tool: "monitor_create", arguments: args }, ctx, null);
  const text = textOf(out);
  assert.notEqual(out.isError, true, text);
  assert.equal(posts(calls).length, 0);
  assert.doesNotMatch(text, /confirm_token/);
  assert.match(text, /mon_dup/);
  assert.match(text, /\$0\.06/);
  assert.match(text, /1 monitors in use \(the documented limit is 30 per account\)/);
});

test("at or over the documented 30 the preview warns but leaves the decision to the API", async () => {
  // Observed 2026-12-02: the shared production account held 34 active monitors, so 30 is not a hard cap there.
  api({ pages: [Array.from({ length: 34 }, (_, i) => mon(`mon_${i}`, { query: `q${i}` }))] });
  const text = textOf(await w.handleMonitorPreview({ tool: "monitor_create", arguments: args }, ctx, secret));
  assert.match(text, /34 monitors in use/);
  assert.match(text, /400101/);
});

test("the preview validates its arguments against monitor_create's schema", async () => {
  const calls = api();
  const out = await w.handleMonitorPreview({ tool: "monitor_create", arguments: { type: "topic", name: "[t] long", topic: { query: "x".repeat(501) } } }, ctx, secret);
  assert.equal(out.isError, true);
  assert.match(textOf(out), /at most 500/);
  assert.equal(calls.length, 0);
});
