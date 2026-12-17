/**
 * LIVE: drives the built HTTP server's search, premier_search, broad_search and
 * image_search against the production API with `user_location`. The invalid
 * values come back as API 400s, which proves the schema takes the parameter and
 * the request carries it; one valid call per tool is billed. Runs only with
 * OCTEN_LIVE_USER_LOCATION=1 and OCTEN_API_KEY set.
 * Run: npm run build && OCTEN_LIVE_USER_LOCATION=1 OCTEN_API_KEY=... node test/live/userLocation.live.mjs
 */
import { startHttp } from "../helpers.mjs";

const KEY = process.env.OCTEN_API_KEY;
if (process.env.OCTEN_LIVE_USER_LOCATION !== "1" || !KEY) {
  console.log("skipped: set OCTEN_LIVE_USER_LOCATION=1 and OCTEN_API_KEY");
  process.exit(0);
}
let failures = 0;

function check(label, cond, detail = "") {
  console.log(`${cond ? "ok  " : "FAIL"} ${label}${cond ? "" : `\n     ${String(detail).slice(0, 800)}`}`);
  if (!cond) failures++;
}

async function call(port, name, args) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "x-api-key": KEY },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await res.text();
  const data = text.split("\n").filter((l) => l.startsWith("data: ")).pop();
  const msg = data ? JSON.parse(data.slice(6)) : JSON.parse(text);
  return { isError: msg.result?.isError === true, text: (msg.result?.content ?? []).map((c) => c.text).join("\n") };
}

const TOOLS = [
  ["search", { query: "best coffee shops" }],
  ["premier_search", { query: "best coffee shops" }],
  ["broad_search", { query: "best coffee shops", max_queries: 2 }],
  ["image_search", { query: "coffee shop interior" }],
];
const INVALID = [
  ["country asdf", { country: "asdf" }, /Param user_location\.country must be an ISO 3166-1 alpha-2 code or a country name/],
  ["timezone Mars/Olympus", { timezone: "Mars/Olympus" }, /Param user_location\.timezone must be an IANA time zone name/],
  ["city of 101 characters", { city: "a".repeat(101) }, /Param user_location\.city must be at most 100 characters/],
];
const VALID = { type: "approximate", city: "San Francisco", region: "California", country: "US", timezone: "America/Los_Angeles" };

const srv = await startHttp({ OCTEN_API_URL: process.env.OCTEN_API_URL ?? "https://api.octen.ai" });
try {
  for (const [name, base] of TOOLS) {
    for (const [label, loc, want] of INVALID) {
      const r = await call(srv.port, name, { ...base, count: 1, user_location: loc });
      check(`${name}: ${label} → API 400 naming the field`, r.isError && want.test(r.text), r.text);
    }
    const ok = await call(srv.port, name, { ...base, count: 1, user_location: VALID });
    check(`${name}: a valid location → results`, !ok.isError && /Result 1|Image 1|## /.test(ok.text), ok.text);
    console.log(`     meta: ${(ok.text.match(/_[^\n]*request_id[^\n]*_/) ?? [""])[0]}`);
  }
} finally {
  srv.stop();
}
console.log(failures ? `FAILED: ${failures}` : "ALL OK");
process.exit(failures ? 1 : 0);
