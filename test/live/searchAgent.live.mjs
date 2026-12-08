/** LIVE: the built HTTP server against the production Search Agent API; bills about $0.85 plus one auto task (low x3, medium, high, auto).
 * Run: npm run build && OCTEN_LIVE_AGENT=1 OCTEN_API_KEY=... node test/live/searchAgent.live.mjs */
import { startHttp } from "../helpers.mjs";

const KEY = process.env.OCTEN_API_KEY;
if (process.env.OCTEN_LIVE_AGENT !== "1" || !KEY) {
  console.log("skipped: set OCTEN_LIVE_AGENT=1 and OCTEN_API_KEY");
  process.exit(0);
}
let failures = 0;

function check(label, cond, detail = "") {
  console.log(`${cond ? "ok  " : "FAIL"} ${label}${cond ? "" : `\n     ${String(detail).slice(0, 600)}`}`);
  if (!cond) failures++;
}

async function mcp(port, name, args) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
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
  if (msg.error) return { isError: true, blocks: [], text: `JSON-RPC error ${msg.error.code}: ${msg.error.message}` };
  const blocks = (msg.result?.content ?? []).map((c) => c.text);
  return { isError: msg.result?.isError === true, blocks, text: blocks.join("\n") };
}

const idOf = (t) => (t.match(/task_id (agent-\w+)/) ?? [])[1];

/** Submit, then call search_agent_result until the task ends; reports calls and wall time. */
async function run(port, label, args, maxMs = 15 * 60_000) {
  const t0 = Date.now();
  const sub = await mcp(port, "search_agent", args);
  const id = idOf(sub.text);
  const submitMs = Date.now() - t0;
  check(`${label}: submit returns a task_id at once`,
    !sub.isError && /^Submitted · tier /.test(sub.text) && Boolean(id) && /Do not call search_agent again/.test(sub.text), sub.text);
  if (!id) return { id, sub };
  let out;
  let calls = 0;
  let firstRunning = false;
  while (Date.now() - t0 < maxMs) {
    out = await mcp(port, "search_agent_result", { task_id: id });
    calls++;
    if (calls === 1) firstRunning = /^Still running|^No result yet/.test(out.text);
    if (!/^Still running|^No result yet/.test(out.text)) break;
  }
  const ms = Date.now() - t0;
  const cost = (out.text.match(/\(billed (\w+), \$([\d.]+)\)/) ?? []).slice(1);
  console.log(`     ${label}: task_id ${id} · submit ${submitMs}ms · ${calls} result call(s) · ${Math.round(ms / 1000)}s · ` +
    `billed ${cost[0] ?? "?"} $${cost[1] ?? "?"} · first result call still running: ${firstRunning} · ` +
    `answer ${out.blocks[0]?.length ?? 0} chars`);
  return { id, sub, out, calls, ms, cost, firstRunning, submitMs };
}

const srv = await startHttp({ OCTEN_API_URL: process.env.OCTEN_API_URL ?? "https://api.octen.ai" });
const port = srv.port;
try {
  const tools = await mcp(port, null);
  check("tools/list serves both agent tools", tools.includes("search_agent") && tools.includes("search_agent_result"), tools);

  const bad = await mcp(port, "search_agent", { query: "q", tier: "ultra" });
  check("an unknown tier is refused locally", bad.isError, bad.text);

  const missing = await mcp(port, "search_agent_result", { task_id: "agent-00000000000000000000000000000000" });
  check("an unknown task_id says it does not exist or has expired",
    missing.isError && /does not exist or has expired/.test(missing.text), missing.text);

  const schema = {
    type: "object",
    properties: { laureates: { type: "array", items: { type: "object", properties: { name: { type: "string" }, field: { type: "string" } } } } },
    required: ["laureates"],
  };
  const [low, json, medium, high, auto] = await Promise.all([
    run(port, "low", { query: "Who won the 2025 Nobel Prize in Physics, and for what?", tier: "low" }),
    run(port, "json_schema", { query: "List the 2025 Nobel Prize laureates in Chemistry with their field.",
      response_format: { type: "json_schema", schema }, tier: "low" }),
    run(port, "medium", { query: "Compare the battery capacity and EPA-rated range of the three best-selling electric SUVs in the US in 2025.", tier: "medium" }),
    run(port, "high", { query: "What changed in the EU's Carbon Border Adjustment Mechanism timeline during 2025, and which obligations apply from 2026?", tier: "high" }),
    run(port, "auto (default)", { query: "Which country hosted the 2025 World Expo, and how many visitors did it report?" }),
  ]);

  check("low: succeeded with sources and a billed cost",
    /^Status: succeeded · tier low \(billed low, \$0\.05\)/.test(low.out?.text ?? "") && /Sources:\n\[1\] /.test(low.out.text), low.out?.text);
  let parsed;
  try { parsed = JSON.parse(json.out?.blocks[0] ?? ""); } catch { /* reported below */ }
  check("json_schema: the first block parses as the schema's object",
    Array.isArray(parsed?.laureates) && /Status: succeeded/.test(json.out.blocks[1] ?? ""), json.out?.text);
  check("medium: succeeded through search_agent_result", /^Status: succeeded · tier medium/.test(medium.out?.text ?? ""), medium.out?.text);
  check("high: succeeded", /^Status: succeeded · tier high/.test(high.out?.text ?? ""), high.out?.text);
  check("auto: the default tier succeeds and reports what it billed",
    /^Status: succeeded · tier auto \(billed [a-z]+, \$[0-9.]+\)/.test(auto.out?.text ?? ""), auto.out?.text);

  if (low.id) {
    const fu = await run(port, "follow-up", { query: "Which university is each of them affiliated with?", previous_task_id: low.id, tier: "low" });
    check("follow-up on a succeeded task succeeds", /^Status: succeeded/.test(fu.out?.text ?? ""), fu.out?.text);
  }
} finally {
  await srv.stop();
}
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
