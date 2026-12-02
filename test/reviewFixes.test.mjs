/**
 * Findings from the branch review: redirects and gateway errors after writes,
 * create replay after the new monitor is edited, webhook URL in the
 * fingerprint, full create preview, own-property group names.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";
const { requestJson, _setFetchForTests } = await import("../dist/http.js");
const { monitorCall } = await import("../dist/monitorApi.js");
const w = await import("../dist/monitorWrite.js");
const { parseToolsets } = await import("../dist/server.js");

const ctx = { apiKey: "k", transport: "http" };
const secret = randomBytes(32);
const textOf = (out) => out.content.map((c) => c.text).join("\n");
const base = { path: "/monitors", label: "Octen Monitor", defaultTimeoutSec: 10, apiKey: "k" };

test.afterEach(() => _setFetchForTests());

test("writes do not follow redirects; reads keep the default", async () => {
  const seen = [];
  _setFetchForTests(async (_u, init) => { seen.push(init.redirect); return new Response("{}", { status: 200 }); });
  await requestJson({ ...base, method: "POST", retry: "write", body: {} });
  await requestJson({ ...base, method: "GET", retry: "read" });
  assert.deepEqual(seen, ["manual", undefined]);
});

test("a redirect answering a write is an uncertain outcome", async () => {
  _setFetchForTests(async () => new Response(JSON.stringify({ message: "moved" }), { status: 307, headers: { location: "https://elsewhere/monitors" } }));
  const out = await monitorCall(ctx, { method: "POST", path: "/monitors/m/trigger", write: true, label: "Octen Monitor", check: "CHECK-THIS" });
  assert.equal(out.uncertain, true);
  assert.match(out.text, /CHECK-THIS/);
});

test("a gateway 502 or an Octen 5xx after a write is uncertain; after a read it is not", async () => {
  _setFetchForTests(async () => new Response(JSON.stringify({ code: 502, message: "Bad Gateway" }), { status: 502 }));
  const gw = await monitorCall(ctx, { method: "POST", path: "/monitors/m/trigger", write: true, label: "Octen Monitor", check: "CHECK-THIS" });
  assert.equal(gw.uncertain, true);
  assert.match(gw.text, /CHECK-THIS/);
  _setFetchForTests(async () => new Response(JSON.stringify({ code: 500, msg: "Internal error", request_id: "r" }), { status: 500 }));
  const ise = await monitorCall(ctx, { method: "PATCH", path: "/monitors/m", body: {}, write: true, label: "Octen Monitor", check: "CHECK-THIS" });
  assert.equal(ise.uncertain, true);
  _setFetchForTests(async () => new Response(JSON.stringify({ code: 502, message: "Bad Gateway" }), { status: 502 }));
  const rd = await monitorCall(ctx, { method: "GET", path: "/monitors", write: false, label: "Octen Monitor" });
  assert.notEqual(rd.uncertain, true);
});

function api(monitors, created) {
  const calls = [];
  _setFetchForTests(async (url, init) => {
    const u = new URL(String(url));
    calls.push(init.method);
    if (init.method === "GET") return new Response(JSON.stringify({ code: 0, request_id: "r", data: { monitors, next_cursor: "" } }));
    return new Response(JSON.stringify({ code: 0, request_id: "r", data: created }));
  });
  return calls;
}

test("replaying a create token is refused even after the new monitor was edited to no longer match", async () => {
  const args = { type: "topic", name: "[t] watch", topic: { query: "solid-state battery" } };
  api([], {});
  const token = textOf(await w.handleMonitorPreview({ tool: "monitor_create", arguments: args }, ctx, secret)).match(/confirm_token: (\S+)/)[1];
  const edited = { monitor_id: "mon_new", name: "[t] watch", type: "topic", status: "active", query: "something else", created_at: new Date().toISOString() };
  const calls = api([edited], edited);
  const out = await w.handleMonitorCreate({ ...args, confirm_token: token }, ctx, secret);
  assert.equal(out.isError, true, textOf(out));
  assert.match(textOf(out), /mon_new/);
  assert.equal(calls.filter((m) => m !== "GET").length, 0);
});

test("the settings fingerprint changes with the webhook URL, not with its secret", () => {
  const m = { name: "n", type: "topic", webhook: { url: "https://a.example/h", secret: "s1" } };
  assert.notEqual(w.settingsFingerprint(m), w.settingsFingerprint({ ...m, webhook: { url: "https://b.example/h", secret: "s1" } }));
  assert.equal(w.settingsFingerprint(m), w.settingsFingerprint({ ...m, webhook: { url: "https://a.example/h", secret: "s2" } }));
});

test("the create preview shows domain filters and every other supplied setting", async () => {
  api([], {});
  const text = textOf(await w.handleMonitorPreview({ tool: "monitor_create", arguments: {
    type: "topic", name: "[t] full", topic: { query: "q", include_domains: ["example.com"], exclude_domains: ["spam.example"], full_content: { enable: true }, include_images: true },
    metadata: { team: "growth" },
  } }, ctx, secret));
  for (const s of ["example.com", "spam.example", "full_content", "include_images", "team"]) assert.ok(text.includes(s), s);
});

test("tool group names are own properties only", () => {
  assert.ok("error" in parseToolsets("constructor"));
  assert.ok("error" in parseToolsets("toString"));
});
