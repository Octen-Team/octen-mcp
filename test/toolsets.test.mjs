/**
 * Tool groups, read-only mode and the default roster, over HTTP and stdio;
 * and the confirmation token never reaching the log.
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { ambientEnv, startHttp, waitForStderr } from "./helpers.mjs";

const SECRET = "s".repeat(40);
const STDIO = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "index.js");
const MONITOR_READS = ["monitor_list", "monitor_get", "monitor_runs", "monitor_run", "monitor_events"];
const MONITOR_WRITES = ["monitor_preview", "monitor_create", "monitor_update", "monitor_delete", "monitor_trigger"];

async function post(port, query, body, headers = {}) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp${query}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "x-api-key": "k", ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const data = text.split("\n").filter((l) => l.startsWith("data: ")).pop();
  return { status: res.status, msg: data ? JSON.parse(data.slice(6)) : (text ? JSON.parse(text) : undefined) };
}
const names = async (port, query = "") =>
  (await post(port, query, { jsonrpc: "2.0", id: 1, method: "tools/list" })).msg.result.tools.map((t) => t.name);
const callTool = (port, query, name, args) =>
  post(port, query, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } });

test("HTTP: default, toolsets and their union with tools", async () => {
  const srv = await startHttp({ OCTEN_MCP_CONFIRM_SECRET: SECRET });
  try {
    assert.equal((await names(srv.port)).length, 21);
    assert.equal((await names(srv.port, "?toolsets=search")).length, 11);
    assert.deepEqual((await names(srv.port, "?toolsets=monitor")).sort(), [...MONITOR_READS, ...MONITOR_WRITES].sort());
    const union = await names(srv.port, "?tools=search&toolsets=monitor");
    assert.equal(union.length, 11);
    assert.ok(union.includes("search") && union.includes("monitor_create"));
  } finally { srv.stop(); }
});

test("HTTP: read_only lists no write tool and no preview, and refuses calls to them", async () => {
  const srv = await startHttp({ OCTEN_MCP_CONFIRM_SECRET: SECRET });
  try {
    const listed = await names(srv.port, "?read_only=true");
    assert.equal(listed.length, 16);
    for (const n of MONITOR_WRITES) assert.ok(!listed.includes(n), n);
    const r = await callTool(srv.port, "?read_only=true", "monitor_delete", { id: "mon_1", confirm_token: "x" });
    assert.match(r.msg.result.content[0].text, /not enabled for this connection/);
  } finally { srv.stop(); }
});

test("HTTP: without a confirmation secret only monitor_delete is withheld, and the log says why", async () => {
  const srv = await startHttp({ OCTEN_MCP_CONFIRM_SECRET: "" });
  try {
    const listed = await names(srv.port);
    assert.equal(listed.length, 20);
    assert.ok(!listed.includes("monitor_delete"));
    assert.match(srv.stderr(), /confirm_secret_missing/);
  } finally { srv.stop(); }
});

test("HTTP: unknown group and bad read_only values are refused with the valid choices", async () => {
  const srv = await startHttp({ OCTEN_MCP_CONFIRM_SECRET: SECRET });
  try {
    const bad = await post(srv.port, "?toolsets=nope", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(bad.status, 400);
    assert.match(bad.msg.error.message, /search, monitor/);
    assert.equal((await post(srv.port, "?read_only=maybe", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status, 400);
  } finally { srv.stop(); }
});

function stdioList(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [STDIO], { env: { ...ambientEnv(), OCTEN_API_KEY: "k", ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`no answer: ${err}`)); }, 8000);
    child.stderr.on("data", (d) => { err += d; });
    child.on("exit", (code) => { if (code) { clearTimeout(timer); resolve({ code, err }); } });
    child.stdout.on("data", (d) => {
      out += d;
      const lines = out.split("\n");
      out = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id === 2) { clearTimeout(timer); child.kill(); resolve({ names: msg.result.tools.map((t) => t.name) }); }
      }
    });
    const send = (m) => child.stdin.write(JSON.stringify(m) + "\n");
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  });
}

test("stdio: OCTEN_TOOLSETS and OCTEN_READ_ONLY", async () => {
  assert.equal((await stdioList({})).names.length, 21);
  assert.equal((await stdioList({ OCTEN_TOOLSETS: "search" })).names.length, 11);
  assert.equal((await stdioList({ OCTEN_READ_ONLY: "1" })).names.length, 16);
  const bad = await stdioList({ OCTEN_TOOLSETS: "nope" });
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /search, monitor/);
});

test("the confirmation token never reaches the log", async () => {
  const up = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      const data = req.method === "DELETE"
        ? { monitor_id: "mon_new", status: "deleted" }
        : { monitor_id: "mon_new", name: "n", type: "topic", status: "active", topic: { query: "q" }, schedule: { interval: "1h" } };
      res.end(JSON.stringify({ code: 0, request_id: "r", data }));
    });
  });
  await new Promise((r) => up.listen(0, r));
  const srv = await startHttp({ OCTEN_MCP_CONFIRM_SECRET: SECRET, OCTEN_MCP_LOG: "json", OCTEN_API_URL: `http://127.0.0.1:${up.address().port}` });
  try {
    const pv = await callTool(srv.port, "", "monitor_preview", { tool: "monitor_delete", arguments: { id: "mon_new" } });
    const token = pv.msg.result.content[0].text.match(/confirm_token: (\S+)/)[1];
    const done = await callTool(srv.port, "", "monitor_delete", { id: "mon_new", confirm_token: token });
    assert.match(done.msg.result.content[0].text, /Deleted/);
    const log = await waitForStderr(srv, /call_returning[\s\S]*call_returning/);
    assert.equal(log.includes(token), false);
  } finally { srv.stop(); up.close(); }
});
