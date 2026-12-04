/**
 * LIVE: drives the built HTTP server's business_search against the production API
 * to check `records` (SEC filings). Each call is billed, so it runs only with
 * OCTEN_LIVE_BUSINESS=1 and OCTEN_API_KEY set.
 * Run: npm run build && OCTEN_LIVE_BUSINESS=1 OCTEN_API_KEY=... node test/live/businessRecords.live.mjs
 */
import { startHttp } from "../helpers.mjs";

const KEY = process.env.OCTEN_API_KEY;
if (process.env.OCTEN_LIVE_BUSINESS !== "1" || !KEY) {
  console.log("skipped: set OCTEN_LIVE_BUSINESS=1 and OCTEN_API_KEY");
  process.exit(0);
}
let failures = 0;

function check(label, cond, detail = "") {
  console.log(`${cond ? "ok  " : "FAIL"} ${label}${cond ? "" : `\n     ${String(detail).slice(0, 800)}`}`);
  if (!cond) failures++;
}

async function call(port, args) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "x-api-key": KEY },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "business_search", arguments: args } }),
  });
  const text = await res.text();
  const data = text.split("\n").filter((l) => l.startsWith("data: ")).pop();
  const msg = data ? JSON.parse(data.slice(6)) : JSON.parse(text);
  return { isError: msg.result?.isError === true, text: (msg.result?.content ?? []).map((c) => c.text).join("\n") };
}

/** The filing blocks of a response, without their highlight and content sections. */
function filings(text) {
  return text.split("\n\n---\n\n").filter((b) => b.startsWith("## Filing ")).map((b) => b.split("\n\n### ")[0]);
}

const srv = await startHttp({ OCTEN_API_URL: process.env.OCTEN_API_URL ?? "https://api.octen.ai" });
const port = srv.port;
try {
  const f4 = await call(port, { query: "Apple insider Form 4 sales", count: 1, entities: { enable: false }, records: { count: 3 } });
  const f4b = filings(f4.text);
  // The query is text, not a form filter: other forms may come back, so check the Form 4s among them.
  const form4 = f4b.filter((b) => /\*\*Facts:\*\* form=4, /.test(b));
  check("Form 4: up to three filings, the Form 4s with parties and transactions",
    !f4.isError && f4b.length >= 1 && f4b.length <= 3 && form4.length >= 1 &&
    form4.every((b) => /\*\*Parties:\*\* .*\(company, issuer; sec_cik=/.test(b) && /^transactions \(\d+\):$/m.test(b)),
    f4.text);

  const q = await call(port, {
    query: "Apple 10-Q condensed consolidated statements of operations net sales",
    count: 1, entities: { enable: false }, records: { count: 5, sources: ["edgar"] },
  });
  const qb = filings(q.text);
  check("10-Q: a table renders as columns and rows", !q.isError && qb.some((b) => /^table: /m.test(b) && /^ {2}columns: /m.test(b) && /^ {2}Total net sales \| /m.test(b)), q.text);
  // The facts part alone: everything after the leading title, URL and metadata lines, minus a trailing truncation note.
  const META = /^(## Filing |https?:\/\/|\*\*(Filed|Source|Parties):\*\* )/;
  const NOTE = "\n(facts truncated at 4000 characters; the full filing is at the URL above)";
  const factsLen = (b) => {
    const lines = b.split("\n");
    let i = 0;
    while (i < lines.length && META.test(lines[i])) i++;
    const facts = lines.slice(i).join("\n");
    return (facts.endsWith(NOTE.slice(1)) ? facts.slice(0, -NOTE.length) : facts).length;
  };
  check("10-Q: every filing's facts stay within the 4,000-character budget", qb.length > 0 && qb.every((b) => factsLen(b) <= 4000),
    qb.map((b) => `${b.split("\n")[0]} facts=${factsLen(b)}`).join("\n"));

  const fc = await call(port, {
    query: "Apple insider Form 4 sales", count: 1, entities: { enable: false },
    records: { count: 2 }, full_content: { enable: true, max_tokens: 300 },
  });
  const fcBlocks = fc.text.split("\n\n---\n\n").filter((b) => b.startsWith("## Filing "));
  check("full_content: each filing carries its content", !fc.isError && fcBlocks.length >= 1 && fcBlocks.length <= 2 && fcBlocks.every((b) => /\n### Content\n\S/.test(b)), fc.text);
  console.log(`     meta: ${(fc.text.match(/_[^\n]*request_id[^\n]*_/) ?? [""])[0]}`);

  const off = await call(port, { query: "Apple insider Form 4 sales", count: 1, entities: { enable: false }, records: { enable: false } });
  check("records.enable=false: no filings", !off.isError && !/## Filing /.test(off.text) && /## Result 1\/1/.test(off.text), off.text);

  // Records are filtered by filing date, whatever time_basis says. A fixed window that holds
  // several known Apple Form 4 filings (2026-10-05, 10-08, 10-19), so an empty result is a regression.
  const lo = Date.parse("2026-10-01T00:00:00Z");
  const hi = Date.parse("2026-11-01T00:00:00Z");
  const win = await call(port, {
    query: "Apple insider Form 4 sales", count: 1, entities: { enable: false }, records: { count: 5 },
    start_time: "2026-10-01T00:00:00Z", end_time: "2026-10-31T23:59:59Z",
  });
  const dates = filings(win.text).map((b) => Date.parse((b.match(/^\*\*Filed:\*\* (\S+)$/m) ?? [])[1]));
  check("start_time/end_time: every filing has a filing date inside the window",
    !win.isError && dates.length > 0 && dates.every((d) => d >= lo && d < hi), win.text.match(/\*\*Filed:\*\* \S+/g));
} finally {
  srv.stop();
}
console.log(failures ? `FAILED: ${failures}` : "ALL OK");
process.exit(failures ? 1 : 0);
