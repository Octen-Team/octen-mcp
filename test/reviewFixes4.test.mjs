/**
 * Findings from the targeted re-review of b65c0db.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { startHttp, waitForStderr } from "./helpers.mjs";

process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";
const { stripSecrets } = await import("../dist/monitorApi.js");
const w = await import("../dist/monitorWrite.js");

async function list(port, query) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp${query}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "x-api-key": "k" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  const text = await res.text();
  const data = text.split("\n").filter((l) => l.startsWith("data: ")).pop();
  return { status: res.status, msg: data ? JSON.parse(data.slice(6)) : JSON.parse(text) };
}

test("without a confirmation secret, naming monitor_delete is refused with the reason", async () => {
  const srv = await startHttp({ OCTEN_MCP_CONFIRM_SECRET: "" });
  try {
    const r = await list(srv.port, "?tools=monitor_delete");
    assert.equal(r.status, 400);
    assert.match(r.msg.error.message, /monitor_delete/);
    assert.match(r.msg.error.message, /OCTEN_MCP_CONFIRM_SECRET/);
    const typo = await list(srv.port, "?tools=serch");
    assert.doesNotMatch(typo.msg.error.message, /Available:[^.]*monitor_delete/);
    assert.equal((await list(srv.port, "?tools=monitor_create")).status, 200, "other writes need no secret");
  } finally { srv.stop(); }
});

test("with read_only, naming a write tool still just filters it out", async () => {
  const srv = await startHttp({ OCTEN_MCP_CONFIRM_SECRET: "s".repeat(40) });
  try {
    const r = await list(srv.port, "?tools=search,monitor_create&read_only=true");
    assert.equal(r.status, 200);
    assert.deepEqual(r.msg.result.tools.map((t) => t.name), ["search"]);
  } finally { srv.stop(); }
});

test("monitor_update is marked open-world", () => {
  assert.equal(w.monitorUpdateTool.annotations.openWorldHint, true);
});

test("user keys named __proto__ survive secret stripping as own data", () => {
  const input = JSON.parse('{"metadata":{"__proto__":"x","a":"b"},"webhook":{"url":"u","secret":"s"}}');
  const out = stripSecrets(input);
  assert.equal(Object.hasOwn(out.metadata, "__proto__"), true);
  assert.equal(out.metadata["__proto__"], "x");
  assert.equal(out.webhook.secret, undefined);
});

test("request traces log the path without its query string", async () => {
  const http = await import("node:http");
  const up = http.createServer((_q, res) => { res.end(JSON.stringify({ code: 0, request_id: "r", data: { monitors: [], next_cursor: "" } })); });
  await new Promise((r) => up.listen(0, r));
  const srv = await startHttp({ OCTEN_MCP_CONFIRM_SECRET: "s".repeat(40), OCTEN_MCP_LOG: "json", OCTEN_API_URL: `http://127.0.0.1:${up.address().port}` });
  try {
    await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "x-api-key": "k" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "monitor_list", arguments: { name: "private-filter-xyz" } } }),
    }).then((r) => r.text());
    const log = await waitForStderr(srv, /"path":"\/monitors"/);
    assert.match(log, /"path":"\/monitors"/);
    assert.doesNotMatch(srv.stderr(), /private-filter-xyz/);
  } finally { srv.stop(); up.close(); }
});
