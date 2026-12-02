/**
 * Findings from the targeted re-review of the second fix commit.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";
const { _setFetchForTests } = await import("../dist/http.js");
const { monitorCall, stripSecrets } = await import("../dist/monitorApi.js");
const { renderMonitor } = await import("../dist/monitorRender.js");
const w = await import("../dist/monitorWrite.js");

const ctx = { apiKey: "k", transport: "http" };
const secret = randomBytes(32);
const textOf = (out) => out.content.map((c) => c.text).join("\n");
test.afterEach(() => _setFetchForTests());

function reply(data) {
  const calls = [];
  _setFetchForTests(async (u, init) => {
    calls.push({ method: init.method, url: String(u) });
    return new Response(JSON.stringify({ code: 0, request_id: "r", ...(data === undefined ? {} : { data }) }));
  });
  return calls;
}

test("a monitor list reply without its monitors array issues no create token", async () => {
  reply({});
  const out = await w.handleMonitorPreview({ tool: "monitor_create", arguments: { type: "topic", name: "[t] a", topic: { query: "q" } } }, ctx, secret);
  assert.equal(out.isError, true);
  assert.doesNotMatch(textOf(out), /confirm_token/);
});

test("update and delete previews refuse a record that is not the requested monitor", async () => {
  reply({});
  assert.equal((await w.handleMonitorPreview({ tool: "monitor_delete", arguments: { id: "mon_1" } }, ctx, secret)).isError, true);
  reply({ monitor_id: "mon_other", name: "x", type: "topic", status: "active" });
  assert.equal((await w.handleMonitorPreview({ tool: "monitor_update", arguments: { id: "mon_1", name: "y" } }, ctx, secret)).isError, true);
});

test("setting a field and clearing it in the same update is refused", async () => {
  const calls = reply({ monitor_id: "mon_1", name: "x", type: "topic", status: "active" });
  const out = await w.handleMonitorPreview({ tool: "monitor_update", arguments: { id: "mon_1", email: { to: ["a@example.com"] }, clear: ["email"] } }, ctx, secret);
  assert.equal(out.isError, true);
  assert.match(textOf(out), /email/);
  assert.equal(calls.length, 0);
});

test("only the webhook signing secret is removed; user fields named secret stay", () => {
  const out = stripSecrets({ webhook: { url: "u", secret: "s" }, metadata: { secret: "mine" }, events: [{ fields: { secret: 1 } }] });
  assert.deepEqual(out, { webhook: { url: "u" }, metadata: { secret: "mine" }, events: [{ fields: { secret: 1 } }] });
});

test("dot-segment ids are refused before any request", async () => {
  const calls = reply({});
  for (const id of [".", ".."]) {
    const out = await monitorCall(ctx, { method: "GET", path: `/monitors/${encodeURIComponent(id)}`, write: false, label: "Octen Monitor" });
    assert.equal(out.ok, false);
    assert.match(out.text, /id/i);
  }
  assert.equal(calls.length, 0);
});

test("monitor_get shows stored topic options and field descriptions", () => {
  const text = renderMonitor({
    monitor_id: "mon_1", type: "topic", status: "active", name: "n",
    topic: { query: "q", highlight: { enable: true, max_tokens: 1024 }, full_content: { enable: false }, include_images: false,
      output_schema: [{ field_name: "price", field_type: "number", field_desc: "Pro plan price" }] },
  });
  for (const s of ["highlight", "full_content", "include_images", "Pro plan price"]) assert.ok(text.includes(s), s);
});
