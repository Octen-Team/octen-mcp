/**
 * monitor_preview + monitor_create: the preview never writes; the create
 * needs a valid token and re-checks for matching monitors before it writes.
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
function api({ pages = [[]], created = mon("mon_new") } = {}) {
  const calls = [];
  let page = 0;
  _setFetchForTests(async (url, init) => {
    const u = new URL(String(url));
    calls.push({ method: init.method, path: u.pathname, search: u.search, body: init.body ? JSON.parse(init.body) : undefined });
    if (init.method === "GET" && u.pathname === "/monitors") {
      const i = u.searchParams.get("cursor") ? Number(u.searchParams.get("cursor")) : (page = 0);
      const items = pages[i] ?? [];
      return new Response(JSON.stringify(env({ monitors: items, next_cursor: i + 1 < pages.length ? String(i + 1) : "" })));
    }
    if (init.method === "POST" && u.pathname === "/monitors") return new Response(JSON.stringify(env(created)));
    return new Response(JSON.stringify({ code: 404101, msg: "not found", request_id: "r" }), { status: 404 });
  });
  return calls;
}
const writes = (calls) => calls.filter((c) => c.method !== "GET");

const args = { type: "topic", name: "[t] battery", topic: { query: "Solid-state battery " }, schedule: { interval: "1d" } };
const preview = (a = args) => w.handleMonitorPreview({ tool: "monitor_create", arguments: a }, ctx, secret);
const tokenOf = (out) => textOf(out).match(/confirm_token: (\S+)/)[1];

test.afterEach(() => _setFetchForTests());

test("the preview reads every page, writes nothing, and lists matching monitors", async () => {
  const calls = api({ pages: [[mon("mon_a", { query: "other" })], [mon("mon_dup")]] });
  const out = await preview();
  const text = textOf(out);
  assert.notEqual(out.isError, true, text);
  assert.equal(writes(calls).length, 0);
  assert.equal(calls.filter((c) => c.path === "/monitors").length, 2);
  assert.ok(text.startsWith("Not created yet."));
  assert.match(text, /mon_dup/);
  assert.doesNotMatch(text, /mon_a\b.*matches/);
  assert.match(text, /2 monitors in use \(the documented limit is 30 per account\)/);
  assert.match(text, /first run starts right away/i);
  assert.match(text, /\$0\.06/);
  assert.match(text, /confirm_token: \S+/);
  assert.match(text, /expires/i);
});

test("page URLs match regardless of scheme, host case and a trailing slash", async () => {
  api({ pages: [[mon("mon_p", { type: "page", query: undefined, urls: ["https://example.com/a"] })]] });
  const out = await preview({ type: "page", name: "[t] page", page: { urls: ["http://Example.com/a/"] } });
  assert.match(textOf(out), /mon_p/);
});

test("at or over the documented 30 the preview warns but leaves the decision to the API", async () => {
  // Observed 2026-12-02: the shared production account held 34 active monitors, so 30 is not a hard cap there.
  api({ pages: [Array.from({ length: 34 }, (_, i) => mon(`mon_${i}`, { query: `q${i}` }))] });
  const text = textOf(await preview());
  assert.match(text, /34 monitors in use \(the documented limit is 30 per account\)/);
  assert.match(text, /400101/);
  assert.match(text, /confirm_token: \S+/);
});

test("monitor_create without a token names monitor_preview and sends nothing", async () => {
  const calls = api();
  const out = await w.handleMonitorCreate(args, ctx, secret);
  assert.equal(out.isError, true);
  assert.match(textOf(out), /monitor_preview/);
  assert.equal(calls.length, 0);
});

test("a confirmed create re-lists, then posts the arguments without the token", async () => {
  const calls = api({ pages: [[]], created: mon("mon_new", { webhook: { url: "u", secret: "s" } }) });
  const token = tokenOf(await preview());
  const out = await w.handleMonitorCreate({ ...args, confirm_token: token }, ctx, secret);
  const text = textOf(out);
  assert.notEqual(out.isError, true, text);
  const posts = writes(calls);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0].body, args);
  assert.match(text, /mon_new/);
  assert.doesNotMatch(text, /secret/);
});

test("a matching monitor that appeared after the preview blocks the create", async () => {
  api({ pages: [[]] });
  const token = tokenOf(await preview());
  const calls = api({ pages: [[mon("mon_late")]] });
  const out = await w.handleMonitorCreate({ ...args, confirm_token: token }, ctx, secret);
  assert.equal(out.isError, true);
  assert.match(textOf(out), /mon_late/);
  assert.equal(writes(calls).length, 0);
});

test("replaying a token after a successful create is refused", async () => {
  api({ pages: [[]] });
  const token = tokenOf(await preview());
  api({ pages: [[]] });
  await w.handleMonitorCreate({ ...args, confirm_token: token }, ctx, secret);
  const calls = api({ pages: [[mon("mon_new")]] });
  const out = await w.handleMonitorCreate({ ...args, confirm_token: token }, ctx, secret);
  assert.equal(out.isError, true);
  assert.equal(writes(calls).length, 0);
});

test("a token for other arguments is refused", async () => {
  api({ pages: [[]] });
  const token = tokenOf(await preview());
  const calls = api({ pages: [[]] });
  const out = await w.handleMonitorCreate({ ...args, name: "changed", confirm_token: token }, ctx, secret);
  assert.equal(out.isError, true);
  assert.equal(writes(calls).length, 0);
});

test("monitor_create has no webhook parameter", () => {
  assert.match(validateArgs(w.monitorCreateTool.inputSchema, { ...args, webhook: { url: "https://x" } }), /Unknown parameter `webhook`/);
});

test("the preview validates its arguments against monitor_create's schema", async () => {
  const calls = api();
  const out = await preview({ type: "topic", name: "[t] long", topic: { query: "x".repeat(501) } });
  assert.equal(out.isError, true);
  assert.match(textOf(out), /at most 500/);
  assert.equal(calls.length, 0);
});

test("without a secret both refuse and send nothing", async () => {
  const calls = api();
  assert.equal((await w.handleMonitorPreview({ tool: "monitor_create", arguments: args }, ctx, null)).isError, true);
  assert.equal((await w.handleMonitorCreate({ ...args, confirm_token: "x" }, ctx, null)).isError, true);
  assert.equal(calls.length, 0);
});
