/** search_agent_result through the real transports: a client that gives up stops the polling,
 * and progress goes out only when the client asked for it. Uses the default 3s poll interval. */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { ambientEnv, startHttp } from "./helpers.mjs";

const STDIO = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const RUNNING = { request_id: "r", task_id: "agent-1", tier: "medium", status: "running", created_at: 1 };
const DONE = { ...RUNNING, status: "succeeded", choices: [{ message: { role: "assistant", content: "done", annotations: [] } }] };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A fake API that counts GETs; `reply(n)` picks the body for the n-th one. */
async function upstream(reply = () => RUNNING) {
  const up = { gets: 0 };
  up.server = http.createServer((req, res) => {
    up.gets++;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(reply(up.gets)));
  });
  await new Promise((r) => up.server.listen(0, r));
  up.url = `http://127.0.0.1:${up.server.address().port}`;
  return up;
}

async function untilFirstGet(up) {
  for (let i = 0; i < 200 && up.gets === 0; i++) await sleep(10);
  assert.equal(up.gets, 1, "the first GET never arrived");
}

test("HTTP: search_agent and search_agent_result reach the API with the caller's key and forwarded headers", async () => {
  const seen = [];
  const up = { server: http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, key: req.headers["x-api-key"], realIp: req.headers["x-real-ip"], body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(req.method === "POST" ? { ...RUNNING, status: "queued", tier: "auto" } : DONE));
    });
  }) };
  await new Promise((r) => up.server.listen(0, r));
  const srv = await startHttp({ OCTEN_API_URL: `http://127.0.0.1:${up.server.address().port}`, OCTEN_API_KEY: "ENV-KEY" });
  try {
    const call = async (name, args) => {
      const res = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "x-api-key": "per-request-key" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }),
      });
      const text = await res.text();
      const data = text.split("\n").filter((l) => l.startsWith("data: ")).pop();
      return JSON.parse(data ? data.slice(6) : text).result.content.map((c) => c.text).join("\n");
    };
    assert.match(await call("search_agent", { query: "Who won?" }), /^Submitted · tier auto · task_id agent-1/);
    assert.match(await call("search_agent_result", { task_id: "agent-1" }), /done/);
    assert.deepEqual(seen.map((r) => [r.method, r.url, r.key]),
      [["POST", "/v1/agent", "per-request-key"], ["GET", "/v1/agent/agent-1", "per-request-key"]]);
    assert.deepEqual(JSON.parse(seen[0].body), { messages: [{ role: "user", content: "Who won?" }], tier: "auto" });
    for (const r of seen) assert.ok(r.realIp, `${r.method} lost the forwarded client address`);
  } finally { srv.stop(); up.server.close(); }
});

test("HTTP: closing the connection stops the polling", async () => {
  const up = await upstream();
  const srv = await startHttp({ OCTEN_API_URL: up.url });
  try {
    const ac = new AbortController();
    const call = fetch(`http://127.0.0.1:${srv.port}/mcp`, {
      method: "POST", signal: ac.signal,
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "x-api-key": "k" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call",
        params: { name: "search_agent_result", arguments: { task_id: "agent-1" } } }),
    }).catch(() => {});
    await untilFirstGet(up);
    ac.abort();
    await call;
    await sleep(3500);
    assert.equal(up.gets, 1, "kept polling after the client closed the connection");
  } finally { srv.stop(); up.server.close(); }
});

test("stdio: notifications/cancelled stops the polling", async () => {
  const up = await upstream();
  const child = spawn(process.execPath, [STDIO], {
    env: { ...ambientEnv(), OCTEN_API_KEY: "k", OCTEN_API_URL: up.url, HTTPS_PROXY: "", HTTP_PROXY: "" },
    stdio: ["pipe", "ignore", "ignore"],
  });
  try {
    const send = (m) => child.stdin.write(JSON.stringify(m) + "\n");
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search_agent_result", arguments: { task_id: "agent-1" } } });
    await untilFirstGet(up);
    send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 2, reason: "test" } });
    await sleep(3500);
    assert.equal(up.gets, 1, "kept polling after the client cancelled");
  } finally { child.kill(); up.server.close(); }
});

test("HTTP: without a progressToken no progress is sent", async () => {
  const up = await upstream((n) => (n === 1 ? RUNNING : DONE));
  const srv = await startHttp({ OCTEN_API_URL: up.url });
  try {
    const res = await fetch(`http://127.0.0.1:${srv.port}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "x-api-key": "k" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call",
        params: { name: "search_agent_result", arguments: { task_id: "agent-1" } } }),
    });
    const msgs = (await res.text()).split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
    assert.equal(up.gets, 2, "the call ended before a second poll, so progress was never due");
    assert.deepEqual(msgs.filter((m) => m.method === "notifications/progress"), []);
    assert.match(msgs.at(-1).result.content[0].text, /done/);
  } finally { srv.stop(); up.server.close(); }
});
