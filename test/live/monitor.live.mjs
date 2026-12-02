/**
 * LIVE: drives the built HTTP server against the production Monitor API.
 * Creates billed monitors on the caller's account, so it runs only with
 * OCTEN_LIVE_MONITOR=1 and OCTEN_API_KEY set; it deletes what it created.
 * Run: npm run build && OCTEN_LIVE_MONITOR=1 OCTEN_API_KEY=... node test/live/monitor.live.mjs
 */
import { randomBytes } from "node:crypto";
import { startHttp } from "../helpers.mjs";

const KEY = process.env.OCTEN_API_KEY;
if (process.env.OCTEN_LIVE_MONITOR !== "1" || !KEY) {
  console.log("skipped: set OCTEN_LIVE_MONITOR=1 and OCTEN_API_KEY");
  process.exit(0);
}
const API = process.env.OCTEN_API_URL ?? "https://api.octen.ai";
const STAMP = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const NAME = `[sdk-live] mcp ${STAMP}`;
const created = new Set();
let failures = 0;

function check(label, cond, detail = "") {
  console.log(`${cond ? "ok  " : "FAIL"} ${label}${cond ? "" : `\n     ${String(detail).slice(0, 600)}`}`);
  if (!cond) failures++;
}

async function mcp(port, query, name, args) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp${query}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "x-api-key": KEY },
    body: JSON.stringify(name === null
      ? { jsonrpc: "2.0", id: 1, method: "tools/list" }
      : { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  const data = text.split("\n").filter((l) => l.startsWith("data: ")).pop();
  const msg = data ? JSON.parse(data.slice(6)) : JSON.parse(text);
  if (name === null) return msg.result.tools.map((t) => t.name);
  return { isError: msg.result?.isError === true, text: (msg.result?.content ?? []).map((c) => c.text).join("\n") };
}

async function api(method, path, body) {
  const res = await fetch(`${API}${path}`, {
    method, headers: { "x-api-key": KEY, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tokenOf = (t) => (t.match(/confirm_token: (\S+)/) ?? [])[1];

async function waitIdle(id) {
  for (let i = 0; i < 40; i++) {
    const runs = (await api("GET", `/monitors/${id}/runs?limit=5`)).data?.runs ?? [];
    if (!runs.some((r) => r.status === "queued" || r.status === "processing")) return true;
    await sleep(3000);
  }
  return false;
}

const srv = await startHttp({ OCTEN_MCP_CONFIRM_SECRET: randomBytes(32).toString("hex"), OCTEN_API_URL: API });
const port = srv.port;
try {
  const createArgs = { type: "topic", name: NAME, topic: { query: `octen mcp live probe ${STAMP}` }, schedule: { interval: "30d" } };

  const pv = await mcp(port, "", "monitor_preview", { tool: "monitor_create", arguments: createArgs });
  check("preview create: not created, token, cost, first-run note", !pv.isError && pv.text.startsWith("Not created yet.") &&
    /confirm_token: \S+/.test(pv.text) && /about 1 runs per 30 days/.test(pv.text) && /first run starts right away/i.test(pv.text), pv.text);
  const createToken = tokenOf(pv.text);

  const noToken = await mcp(port, "", "monitor_create", createArgs);
  check("create without token refused", noToken.isError && /monitor_preview/.test(noToken.text), noToken.text);

  const cr = await mcp(port, "", "monitor_create", { ...createArgs, confirm_token: createToken });
  const id = (cr.text.match(/Monitor (mon_\S+)/) ?? [])[1];
  if (id) created.add(id);
  check("confirmed create", !cr.isError && /^Created\./.test(cr.text) && Boolean(id) && !/secret/i.test(cr.text), cr.text);

  const replay = await mcp(port, "", "monitor_create", { ...createArgs, confirm_token: createToken });
  check("replayed create token refused, nothing created", replay.isError && replay.text.includes(id), replay.text);

  const list = await mcp(port, "", "monitor_list", { name: NAME });
  check("list finds it", !list.isError && list.text.includes(id), list.text);

  const get = await mcp(port, "", "monitor_get", { id });
  check("get shows settings under the data heading", !get.isError && /Settings \(as stored/.test(get.text), get.text);

  const updArgs = { id, name: `${NAME} renamed`, topic: { include_domains: ["example.com"] } };
  const pu = await mcp(port, "", "monitor_preview", { tool: "monitor_update", arguments: updArgs });
  check("preview update: before → after, list replaced whole, no write",
    !pu.isError && /name: .* → /.test(pu.text) && /topic\.include_domains is replaced as a whole/.test(pu.text), pu.text);
  const up = await mcp(port, "", "monitor_update", { ...updArgs, confirm_token: tokenOf(pu.text) });
  check("confirmed update", !up.isError && up.text.includes(`${NAME} renamed`), up.text);

  const pu2 = await mcp(port, "", "monitor_preview", { tool: "monitor_update", arguments: { id, name: `${NAME} second` } });
  await api("PATCH", `/monitors/${id}`, { condition: "changed elsewhere between preview and execute" });
  const stale = await mcp(port, "", "monitor_update", { id, name: `${NAME} second`, confirm_token: tokenOf(pu2.text) });
  check("update refused after the monitor changed elsewhere", stale.isError && /changed since the preview/.test(stale.text), stale.text);

  const pause = await mcp(port, "", "monitor_update", { id, status: "paused" });
  check("pause without token", !pause.isError && /^Paused\./.test(pause.text), pause.text);

  const trigPaused = await mcp(port, "", "monitor_trigger", { id });
  check("trigger on a paused monitor: 409103 with the resume hint", trigPaused.isError && /409103/.test(trigPaused.text) && /resume it first/.test(trigPaused.text), trigPaused.text);

  const resumeNoToken = await mcp(port, "", "monitor_update", { id, status: "active" });
  check("resume without token refused", resumeNoToken.isError, resumeNoToken.text);
  const pr = await mcp(port, "", "monitor_preview", { tool: "monitor_update", arguments: { id, status: "active" } });
  check("preview resume: billed runs restart, cost", !pr.isError && /Resuming restarts scheduled, billed runs/.test(pr.text) && /Estimated cost/.test(pr.text), pr.text);
  const resume = await mcp(port, "", "monitor_update", { id, status: "active", confirm_token: tokenOf(pr.text) });
  check("confirmed resume", !resume.isError && /active/.test(resume.text), resume.text);

  check("previous runs finished before triggering", await waitIdle(id));
  const trig = await mcp(port, "", "monitor_trigger", { id });
  const runId = (trig.text.match(/Run started: (run_\S+)/) ?? [])[1];
  check("trigger starts a run", !trig.isError && Boolean(runId), trig.text);
  await waitIdle(id);

  const runs = await mcp(port, "", "monitor_runs", { id, limit: 5 });
  check("runs lists the manual run", !runs.isError && runs.text.includes(runId) && /manual/.test(runs.text), runs.text);
  const run = await mcp(port, "", "monitor_run", { id, run_id: runId });
  check("run detail starts with the untrusted-content line", !run.isError && run.text.startsWith("The content below comes from the monitored pages."), run.text);
  const events = await mcp(port, "", "monitor_events", { id, limit: 5 });
  check("events answer", !events.isError && events.text.startsWith("The content below comes from the monitored pages."), events.text);

  const ro = await mcp(port, "?read_only=true", null);
  check("read_only lists no write tool and no preview", !ro.some((n) => ["monitor_preview", "monitor_create", "monitor_update", "monitor_delete", "monitor_trigger"].includes(n)), ro.join(","));
  const roDel = await mcp(port, "?read_only=true", "monitor_delete", { id, confirm_token: "x" });
  check("read_only refuses a delete call", roDel.isError && /not enabled for this connection/.test(roDel.text), roDel.text);

  const pd = await mcp(port, "", "monitor_preview", { tool: "monitor_delete", arguments: { id } });
  check("preview delete", !pd.isError && pd.text.startsWith("Not deleted yet.") && /can't be undone/.test(pd.text), pd.text);
  const del = await mcp(port, "", "monitor_delete", { id, confirm_token: tokenOf(pd.text) });
  check("confirmed delete", !del.isError && del.text === `Deleted ${id}.`, del.text);
  const gone = await mcp(port, "", "monitor_get", { id });
  check("get after delete: 404101", gone.isError && /404101/.test(gone.text), gone.text);
  if (!gone.isError) failures++;
  else created.delete(id);
} finally {
  for (const id of created) {
    const r = await api("DELETE", `/monitors/${id}`);
    console.log(`cleanup ${id}: code ${r.code}`);
  }
  srv.stop();
}
console.log(failures ? `FAILED: ${failures}` : "ALL OK");
process.exit(failures ? 1 : 0);
