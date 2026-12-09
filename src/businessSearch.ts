/**
 * `business_search` tool — wraps Octen Business Search
 * (https://docs.octen.ai/api-reference/business-search).
 *
 * Web search over business content that also returns the companies and people
 * behind the query as entity cards: profile, identifiers, financials, key
 * people, career history, recent announcements. The cards are the point — they
 * carry what the model would otherwise have to read a dozen pages to assemble,
 * so a company question costs a fraction of the context it used to.
 *
 * It also returns `records`: SEC filings (EDGAR) matching the query, each with
 * the parties involved and a `facts` object whose shape varies by form.
 *
 * Same envelope (`{code, msg, data, meta}`) and `x-api-key` auth as search.
 */
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { formatResult, formatMeta, errorResult, sharedSearchProperties } from "./search.js";
import {
  postJson, OctenHttpError, bodyReadFailure, missingKeyMessage,
  type HandlerContext,
} from "./http.js";
import { jsonResponse } from "./output.js";

const API_KEY = process.env.OCTEN_API_KEY;
const BUSINESS_SEARCH_TIMEOUT_SEC = 30;

export const businessSearchTool: Tool = {
  name: "business_search",
  title: "Business Search",
  annotations: {
    title: "Business Search",
    readOnlyHint: true,
    openWorldHint: true,
    destructiveHint: false,
  },
  description:
    `Look up a company or a person and get a structured card back, plus the ranked sources behind it. A company card carries the profile, identifiers, financial and stock metrics, key people and recent announcements; a person card carries the current position, career history and recent activity. Name two companies in one query and you get a card for each, same fields, ready to compare. It also returns matching SEC filings (EDGAR) with their parties and key facts: Form 4 insider trades, 10-K and 10-Q financial tables, 8-K events. Set \`entities.enable\` or \`records.enable\` to false to leave out the cards or the filings.

USE FOR **any** question about a company or the people in one, including the numbers: revenue, net income, gross profit by quarter and year, share price and 52-week range, funding rounds and who led them, headcount and web traffic, key people and their titles, career history, recent announcements. Also insider buying and selling, figures as filed with the SEC, "what does this company do", due diligence, and how two of them compare.

The card already holds those figures, so a question like "what was their revenue last quarter" is one call here. Reaching for \`search\` means reading a dozen pages for numbers this returns directly, and far more context for the same facts.

NOT FOR breaking coverage of an event — use \`news_search\`, which returns articles and storylines. NOT FOR general web pages — use \`search\`.

Examples: "NVIDIA company overview", "Lisa Su AMD CEO", "Apple insider sales Form 4", "compare Stripe and Adyen payment processing", "semiconductor supply chain outlook".

keywords: company, business, SEC filing, 10-K, 10-Q, 8-K, Form 4, insider trading, due diligence, competitor, executive, CEO, founder, funding, valuation, revenue, earnings, stock, profile, who is, what does company do, compare companies`,
  inputSchema: {
    type: "object",
    properties: {
      ...sharedSearchProperties(
        "query", "count", "include_domains", "exclude_domains",
        "time_basis", "time_range", "start_time", "end_time",
        "language", "highlight", "full_content", "timeout",
      ),
      entities: {
        type: "object",
        description:
          "The company and person cards. On by default — omit to use the " +
          "server default, or disable to leave them out (filings are set " +
          "separately in `records`). The domain, time and language filters " +
          "never apply to the cards.",
        properties: {
          enable: { type: "boolean", default: true, description: "Whether to return entity cards." },
          count: {
            type: "integer",
            minimum: 1,
            maximum: 20,
            default: 2,
            description: "How many entities to profile (1-20).",
          },
          max_activities: {
            type: "integer",
            minimum: 1,
            maximum: 20,
            default: 5,
            description: "Max recent posts/announcements per entity (1-20).",
          },
          max_news: {
            type: "integer",
            minimum: 1,
            maximum: 20,
            default: 5,
            description: "Max news items per entity (1-20).",
          },
        },
      },
      records: {
        type: "object",
        description:
          "SEC filings (EDGAR) that match the query, with their parties and key " +
          "facts. On by default — omit to use the server default. Filtered by " +
          "the time range on the filing date; the domain and language filters do " +
          "not apply, and records are not deduplicated against the ranked results. " +
          "With full_content enabled, each record's full text also counts toward " +
          "full_content billing.",
        properties: {
          enable: { type: "boolean", default: true, description: "Whether to return filings." },
          count: {
            type: "integer",
            minimum: 1,
            maximum: 20,
            default: 5,
            description: "Max filings to return (1-20).",
          },
          sources: {
            type: "array",
            items: { type: "string", enum: ["edgar"] },
            description: "Data sources to search. Empty or omitted searches every available source.",
          },
        },
      },
    },
    required: ["query"],
  },
};

interface BusinessSearchArgs {
  query: string;
  count?: number;
  include_domains?: string[];
  exclude_domains?: string[];
  time_basis?: "auto" | "published" | "crawled";
  time_range?: "day" | "week" | "month" | "year" | "d" | "w" | "m" | "y";
  start_time?: string;
  end_time?: string;
  language?: string[];
  highlight?: { enable?: boolean; max_tokens?: number };
  full_content?: { enable?: boolean; max_tokens?: number };
  entities?: { enable?: boolean; count?: number; max_activities?: number; max_news?: number };
  records?: { enable?: boolean; count?: number; sources?: string[] };
  timeout?: number;
}

/**
 * Flatten one value onto a single line.
 *
 * The card fields are documented by name but not by inner shape, and they
 * differ between a company and a person, so this renders whatever arrives
 * rather than reaching for fields that may not be there. A field the API adds
 * later shows up on its own instead of being silently dropped.
 */
function flatten(v: unknown): string {
  if (v == null) return "";
  if (Array.isArray(v)) return v.map(flatten).filter(Boolean).join("; ");
  if (typeof v === "object") {
    return Object.entries(v as Record<string, unknown>)
      .map(([k, val]) => {
        const f = flatten(val);
        return f ? `${k}=${f}` : "";
      })
      .filter(Boolean)
      .join(", ");
  }
  return String(v);
}

/** `label: value`, or nothing when the value is absent or empty. */
function field(label: string, v: unknown): string {
  const f = flatten(v);
  return f ? `${label}: ${f}` : "";
}

/** `81615003648` → `81.6B`. The raw integer is a digit-counting exercise nothing should have to do. */
function money(v: unknown): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return flatten(v);
  const abs = Math.abs(v);
  for (const [scale, suffix] of [[1e12, "T"], [1e9, "B"], [1e6, "M"], [1e3, "K"]] as const) {
    if (abs >= scale) return `${(v / scale).toFixed(1)}${suffix}`;
  }
  return String(v);
}

/** One period of financials, or one funding round, on a line. */
function periodLine(o: any, fields: readonly (readonly [string, string])[], when?: string): string {
  const label = o?.period ?? o?.round ?? o?.date ?? "";
  const parts = fields
    .map(([key, name]) => (o?.[key] == null ? "" : `${name} ${money(o[key])}`))
    .filter(Boolean);
  // Currency only means something next to an amount; alone it is noise, and a
  // funding round with no amount disclosed is still worth its date.
  if (parts.length && o?.currency) parts[parts.length - 1] += ` ${o.currency}`;
  const date = when && o?.[when] ? ` (${o[when]})` : "";
  return `  ${label}${label && parts.length ? " — " : ""}${parts.join(", ")}${date}`.trimEnd();
}

/**
 * `metrics`, kept structured.
 *
 * Flattening it the generic way put sixteen quarters of financials on one
 * line, which is the opposite of what a tool sold on saving context should
 * do. Each sub-key gets its own shape, and the long series are capped — the
 * recent periods are what a question turns on, and the count of the rest says
 * what was left out.
 */
const SERIES_SHOWN = 4;

function formatMetrics(m: any): string[] {
  if (!m || typeof m !== "object") return [];
  const out: string[] = [];

  const fin = Array.isArray(m.financials) ? m.financials : [];
  if (fin.length) {
    out.push("Financials:");
    out.push(...fin.slice(0, SERIES_SHOWN).map((f: any) =>
      periodLine(f, [["revenue", "revenue"], ["net_income", "net income"], ["gross_profit", "gross profit"]])));
    if (fin.length > SERIES_SHOWN) out.push(`  (+${fin.length - SERIES_SHOWN} earlier periods)`);
  }

  const s = m.stock;
  if (s && typeof s === "object") {
    const bits = [
      s.price != null ? `${s.price}${s.currency ? ` ${s.currency}` : ""}` : "",
      typeof s.todays_change_percent === "number" ? `${s.todays_change_percent.toFixed(2)}% today` : "",
      s.week_52_low != null && s.week_52_high != null ? `52w ${s.week_52_low}-${s.week_52_high}` : "",
      s.date ? `as of ${s.date}` : "",
    ].filter(Boolean);
    if (bits.length) out.push(`Stock: ${bits.join(", ")}`);
  }

  const fund = Array.isArray(m.funding) ? m.funding : [];
  if (fund.length) {
    out.push("Funding:");
    out.push(...fund.slice(0, SERIES_SHOWN).map((f: any) => {
      const line = periodLine(f, [["amount", "amount"]], "date");
      // Dropped before: "who funded them" is a question the card can answer
      // and the ranked results usually cannot.
      const led = flatten(f?.lead_investors);
      return led ? `${line} — led by ${led.split(";").join(", ")}` : line;
    }));
    if (fund.length > SERIES_SHOWN) out.push(`  (+${fund.length - SERIES_SHOWN} earlier rounds)`);
  }

  const w = m.web_traffic;
  if (w && typeof w === "object") {
    const bits = [
      w.visits_monthly != null ? `${money(w.visits_monthly)} visits/month` : "",
      w.rank != null ? `rank ${w.rank}` : "",
    ].filter(Boolean);
    const when = w.period ? ` (${w.period})` : "";
    if (bits.length) out.push(`Web traffic: ${bits.join(", ")}${when}`);
  }

  // Anything the API adds later still shows, rather than being dropped for
  // not being one of the four shapes above.
  for (const [k, v] of Object.entries(m)) {
    if (["financials", "stock", "funding", "web_traffic"].includes(k)) continue;
    const line = field(k, v);
    if (line) out.push(line);
  }
  return out;
}

/**
 * A news item or activity: a line, plus whatever content it carries.
 *
 * These are not duplicates of the ranked results — an entity's news need not
 * appear in `data.results` at all — so rendering only the title discarded
 * `highlight` and `full_content` the caller had enabled and been billed for,
 * leaving a generic headline in place of the facts under it.
 */
function itemLine(n: any): string[] {
  if (typeof n !== "object" || n == null) {
    const f = flatten(n);
    return f ? [`  - ${f}`] : [];
  }
  const head = n.title || n.name || n.text || n.summary || "(untitled)";
  const when = n.time_published || n.time || n.date;
  const out = [`  - ${head}${when ? ` (${when})` : ""}${n.url ? ` — ${n.url}` : ""}`];
  for (const key of ["highlight", "full_content"] as const) {
    if (typeof n[key] === "string" && n[key]) out.push(`    ${n[key]}`);
  }
  return out;
}

/** An entity card: the part of the answer the ranked results would otherwise have to be read for. */
function formatEntity(e: any, idx: number, total: number): string {
  // The API states which it is; inferring from `linkedin_url` was a guess
  // that would have labelled any company with a LinkedIn page a person.
  const kind = typeof e?.type === "string" && e.type
    ? e.type[0].toUpperCase() + e.type.slice(1)
    : e?.current_position || e?.career ? "Person" : "Company";
  const lines = [`## ${kind} ${idx}/${total}: ${e?.name || "(unnamed)"}`];

  if (e?.summary) lines.push(e.summary);

  for (const [label, key] of [
    ["Also known as", "aliases"], ["Identifiers", "identifiers"],
    ["Attributes", "attributes"],
  ] as const) {
    const line = field(label, e?.[key]);
    if (line) lines.push(line);
  }

  lines.push(...formatMetrics(e?.metrics));

  const people = Array.isArray(e?.key_people) ? e.key_people : [];
  if (people.length) {
    const named = people
      .map((p: any) => (typeof p === "object" && p?.name
        ? `${p.name}${p.title ? ` (${p.title})` : ""}`
        : flatten(p)))
      .filter(Boolean);
    if (named.length) lines.push(`Key people: ${named.join("; ")}`);
  }

  const career = Array.isArray(e?.career) ? e.career : [];
  if (career.length) {
    // `organization=AMD, title=Chair & CEO, start=February 2022` is the shape
    // the API sends and not one anybody reads; a role reads as a sentence.
    const roles = career
      .map((c: any) => {
        if (typeof c !== "object" || c == null) return flatten(c);
        const head = [c.title, c.organization].filter(Boolean).join(" at ");
        const span = [c.start, c.end ?? "present"].filter(Boolean).join(" – ");
        return `${head}${head && span ? ` (${span})` : ""}` || flatten(c);
      })
      .filter(Boolean);
    if (roles.length) lines.push("Career:", ...roles.map((r: string) => `  ${r}`));
  }

  for (const [label, key] of [
    ["Position", "current_position"], ["LinkedIn", "linkedin_url"],
  ] as const) {
    const line = field(label, e?.[key]);
    if (line) lines.push(line);
  }

  for (const [label, key] of [["Recent", "activities"], ["News", "news"]] as const) {
    const items = Array.isArray(e?.[key]) ? e[key] : [];
    if (items.length) lines.push(`${label}:`, ...items.flatMap(itemLine));
  }

  return lines.join("\n");
}

// `facts` vary by form (Form 4 transactions, 10-Q tables, a 60-item xbrl array).
// Each kind is capped, then the whole record, so one filing cannot take over the context.
const FACT_ITEMS_SHOWN = 10;
const TABLE_ROWS_SHOWN = 40;
const FACT_TEXT_MAX = 300;
const FACTS_MAX = 4000;
const CAPTION_MAX = 200;
const CELL_MAX = 80;
const TABLE_COLS_SHOWN = 12;
const LEAF_MAX = 120;

/**
 * `flatten` for facts: arrays at any depth keep FACT_ITEMS_SHOWN items and a count,
 * nested text is clipped at LEAF_MAX, and numbers are never clipped.
 */
function flattenFacts(v: unknown, nested = false): string {
  if (v == null) return "";
  if (Array.isArray(v)) {
    const shown = v.slice(0, FACT_ITEMS_SHOWN).map((x) => flattenFacts(x, nested)).filter(Boolean);
    if (v.length > FACT_ITEMS_SHOWN) shown.push(`(+${v.length - FACT_ITEMS_SHOWN} more)`);
    return shown.join("; ");
  }
  if (typeof v === "object") {
    return Object.entries(v as Record<string, unknown>)
      .map(([k, val]) => {
        const f = flattenFacts(val, true).trim();
        return f ? `${k}=${f}` : "";
      })
      .filter(Boolean)
      .join(", ");
  }
  if (typeof v !== "string") return String(v);
  // Line breaks inside a value would break the line structure the output relies on.
  const t = v.replace(/\s+/g, " ").trim();
  return nested ? clip(t, LEAF_MAX) : t;
}

function clip(s: string, max = FACT_TEXT_MAX): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}


function isTable(v: unknown): v is { rows: unknown[]; [k: string]: unknown } {
  return typeof v === "object" && v != null && !Array.isArray(v) && Array.isArray((v as any).rows);
}

// Clipped per cell, never per line, so no column silently disappears; pipes and
// line breaks inside a cell are escaped so they cannot read as structure.
function cell(x: unknown, keepEnd = false): string {
  const one = (t: string) => t.replace(/\s+/g, " ").trim();
  // Headers and row labels often differ only at the end (a date, an attribution), so they lose their middle.
  const short = (t: string) => t.length <= CELL_MAX || !keepEnd ? clip(t, CELL_MAX)
    : `${t.slice(0, CELL_MAX / 2)}…${t.slice(t.length - (CELL_MAX / 2 - 1))}`;
  const text = typeof x === "string" ? short(one(x)) : one(flattenFacts(x, true));
  return text.replace(/[\\|]/g, "\\$&");
}

/** The label column plus at most TABLE_COLS_SHOWN value columns, the same cut for header and rows. */
function cells(row: unknown, isHeader = false): string {
  if (!Array.isArray(row)) return cell(row, isHeader);
  const c = row.slice(0, TABLE_COLS_SHOWN + 1).map((x, i) => cell(x, isHeader || i === 0));
  while (c.length && !c[c.length - 1]) c.pop();
  if (isHeader && c.length && !c[0]) c.shift();
  const extra = row.length - 1 - TABLE_COLS_SHOWN;
  // Blank only if the whole row is; values past the column cap still count as content.
  if (!c.some(Boolean) && !(extra > 0 && row.slice(TABLE_COLS_SHOWN + 1).some((x) => cell(x)))) return "";
  const more = extra > 0 ? `(+${extra} more columns)` : "";
  return c.length ? `${c.join(" | ")}${more && ` ${more}`}` : more;
}

/** `head` lines (caption, columns) come first; the budget never shows a row without them. */
function formatTable(key: string, t: any): FactGroup {
  const meta = [
    typeof t.units === "string" && t.units ? clip(flattenFacts(t.units)) : "",
    typeof t.pieces === "number" && t.pieces > 1 ? `piece ${t.piece ?? "?"} of ${t.pieces}` : "",
    ...Object.entries(t)
      .filter(([k, v]) => !["rows", "header", "caption", "units", "piece", "pieces"].includes(k)
        && (v == null || typeof v !== "object"))
      .map(([k, v]) => (flattenFacts(v) ? `${k}=${typeof v === "string" ? clip(flattenFacts(v)) : flattenFacts(v)}` : "")),
  ].filter(Boolean);
  // The caption is clipped on its own so the units and scale after it survive.
  const caption = typeof t.caption === "string" ? clip(flattenFacts(t.caption), CAPTION_MAX) : "";
  const out = [`${key}: ${caption}${meta.length ? `${caption ? " " : ""}(${meta.join("; ")})` : ""}`];
  if (Array.isArray(t.header) && t.header.some((h: unknown) => flattenFacts(h).trim())) {
    out.push(`  columns: ${cells(t.header, true)}`);
  }
  const head = out.length;
  const rows = t.rows.map((r: unknown) => cells(r)).filter(Boolean);
  out.push(...rows.slice(0, TABLE_ROWS_SHOWN).map((r: string) => `  ${r}`));
  return { lines: out, head, rows: rows.length };
}

// `rows` marks a table: its rows depend on the section labels above them, so they are shown
// in order and stop at the first that does not fit, with the remainder counted.
type FactGroup = { lines: string[]; head: number; rows?: number; counted?: boolean };

function formatFacts(facts: unknown): string[] {
  // An array is rendered like an array field, so it goes through the same budget.
  if (Array.isArray(facts)) return formatFacts({ facts });
  if (facts == null || typeof facts !== "object") {
    const f = typeof facts === "string" ? clip(flattenFacts(facts)) : flattenFacts(facts);
    return f ? [`**Facts:** ${f}`] : [];
  }
  // `form` first: it says how to read everything after it.
  const entries = Object.entries(facts as Record<string, unknown>)
    .sort(([a], [b]) => Number(b === "form") - Number(a === "form"));
  const scalars: string[] = [];
  // Each group's first `head` lines (a list heading, a table caption and columns) label its body.
  const groups: FactGroup[] = [];
  for (const [k, v] of entries) {
    if (v == null || typeof v !== "object") {
      const f = flattenFacts(v);
      if (f) scalars.push(`${k}=${typeof v === "string" ? clip(f) : f}`);
    } else if (isTable(v)) {
      groups.push(formatTable(k, v));
    } else if (Array.isArray(v)) {
      if (!v.length) continue;
      const more = v.length > FACT_ITEMS_SHOWN ? ` (+${v.length - FACT_ITEMS_SHOWN} more)` : "";
      const shown = v.slice(0, FACT_ITEMS_SHOWN);
      if (shown.every((x) => x == null || typeof x !== "object")) {
        const values = shown.map((x) => flattenFacts(x, true)).filter(Boolean);
        if (values.length) groups.push({ lines: [`${k}: ${values.join("; ")}${more}`], head: 0 });
        else if (more) groups.push({ lines: [`${k}:${more}`], head: 0 });
      } else {
        const items = shown.map((x) => flattenFacts(x, true).trim()).filter(Boolean);
        // Entries beyond the cap still get counted, even when every shown one was empty.
        if (!items.length) {
          if (more) groups.push({ lines: [`${k}:${more}`], head: 0 });
          continue;
        }
        const lines = [`${k} (${v.length}):`, ...items.map((x) => `  - ${x}`)];
        if (more) lines.push(`  (+${v.length - FACT_ITEMS_SHOWN} more)`);
        groups.push({ lines, head: 1, counted: Boolean(more) });
      }
    } else {
      const f = flattenFacts(v, true);
      if (f) groups.push({ lines: [`${k}: ${f}`], head: 0 });
    }
  }

  // The budget drops whole fields and lines, never part of one, and skips what does not fit
  // rather than stopping, so a shorter field or line after it still gets in.
  const out: string[] = [];
  let used = 0;
  let truncated = false;
  const put = (line: string) => { out.push(line); used += line.length + 1; };

  let facts1 = "";
  for (const f of scalars) {
    const next = facts1 ? `${facts1}, ${f}` : `**Facts:** ${f}`;
    if (next.length + 1 > FACTS_MAX) { truncated = true; continue; }
    facts1 = next;
  }
  if (facts1) put(facts1);

  const OMITTED = "  - (omitted: too long for the facts budget)";

  for (const g of groups) {
    const heads = g.lines.slice(0, g.head);
    const body = g.lines.slice(g.head);
    const headLen = heads.reduce((n, l) => n + l.length + 1, 0);
    if (used + headLen > FACTS_MAX) { truncated = true; continue; }
    // Real entries first; markers only take what space is left, so they never crowd one out.
    let room = FACTS_MAX - used - headLen;
    const bodyLen = body.reduce((n, l) => n + l.length + 1, 0);
    const rowsMore = (n: number) => `  (+${n} more rows)`;
    // A table that cannot show every row keeps room for the line that counts the rest.
    if (g.rows !== undefined && (bodyLen > room || g.rows > body.length)) room -= rowsMore(g.rows).length + 1;
    let stop = false;
    const keep = body.map((line) => {
      if (stop || line.length + 1 > room) { stop = g.rows !== undefined; return false; }
      room -= line.length + 1;
      return true;
    });
    if (keep.some((k) => !k)) truncated = true;
    // A heading never stands alone: without a data line that fits, the whole group goes.
    // The count line closing a list is not data; nothing else in a body is a marker.
    const isData = (line: string, i: number) => line.trim() !== "" && !(g.counted && i === body.length - 1);
    if (g.head > 0 && !body.some((line, i) => keep[i] && isData(line, i))) {
      if (body.length) truncated = true;
      continue;
    }
    heads.forEach(put);
    body.forEach((line, i) => {
      if (keep[i]) put(line);
      // A skipped list item leaves a marker, so the count in its heading still adds up.
      else if (g.rows === undefined && line.startsWith("  - ") && room >= OMITTED.length + 1) { put(OMITTED); room -= OMITTED.length + 1; }
    });
    if (g.rows !== undefined) {
      const shownRows = keep.filter(Boolean).length;
      if (g.rows > shownRows) put(rowsMore(g.rows - shownRows));
    }
  }
  if (truncated) out.push(`(facts truncated at ${FACTS_MAX} characters; the full filing is at the URL above)`);
  return out;
}

/** A party to a filing: `Apple Inc. (company, issuer; sec_cik=…, stock_ticker=…)`. */
function formatParty(p: any): string {
  if (typeof p !== "object" || p == null) return flattenFacts(p, true);
  const tags = [p.type, p.role].filter((x) => typeof x === "string" && x).join(", ");
  const ids = flattenFacts(p.identifiers, true);
  const paren = [tags, ids].filter(Boolean).join("; ");
  return `${typeof p.name === "string" && p.name ? clip(p.name, LEAF_MAX) : "(unnamed)"}${paren ? ` (${paren})` : ""}`;
}

/** One SEC filing. Not a duplicate of a ranked result: records are a separate retrieval. */
function formatRecord(r: any, idx: number, total: number): string {
  const lines = [`## Filing ${idx}/${total}: ${r?.title || "(untitled)"}`];
  if (r?.url) lines.push(r.url);
  if (r?.time_published) lines.push(`**Filed:** ${r.time_published}`);
  if (r?.source) lines.push(`**Source:** ${r.source}`);
  const parties = Array.isArray(r?.entities)
    ? [
      ...r.entities.slice(0, FACT_ITEMS_SHOWN).map(formatParty).filter(Boolean),
      ...(r.entities.length > FACT_ITEMS_SHOWN ? [`(+${r.entities.length - FACT_ITEMS_SHOWN} more)`] : []),
    ].join("; ")
    : flattenFacts(r?.entities, true);
  if (parties) lines.push(`**Parties:** ${parties}`);
  lines.push(...formatFacts(r?.facts));
  if (typeof r?.highlight === "string" && r.highlight) lines.push(`\n### Highlight\n${r.highlight}`);
  // Not clipped: the caller asked for it, sized it with max_tokens, and is billed for it.
  if (typeof r?.full_content === "string" && r.full_content) lines.push(`\n### Content\n${r.full_content}`);
  return lines.join("\n");
}

/** Handler — POSTs to Octen Business Search and reshapes the response for the LLM. */
export async function handleBusinessSearch(rawArgs: Record<string, unknown>, ctx?: HandlerContext): Promise<CallToolResult> {
  const args = rawArgs as unknown as BusinessSearchArgs;

  if (typeof args.query !== "string" || args.query.trim().length === 0) {
    return errorResult("`query` must be a non-empty string");
  }
  // When a transport supplies ctx, it is authoritative — no env fallback. The
  // stdio entry resolves the env key into ctx itself; falling back here would
  // let an unauthenticated HTTP caller silently ride the deployment's own
  // credential. The bare fallback exists only for direct in-process callers
  // (the unit suites) that invoke handlers without a transport.
  const apiKey = ctx ? ctx.apiKey : API_KEY;
  if (!apiKey) {
    return errorResult(missingKeyMessage(ctx));
  }

  // `timeout` is an HTTP-client concern, not part of the search payload.
  const { timeout, ...payloadArgs } = args;

  // Drop undefined fields so server defaults apply — `entities` in particular
  // is on by default at the API, and injecting our own copy of that default
  // would pin it here the next time the API moves it.
  const body: Record<string, unknown> = { query: payloadArgs.query };
  for (const [key, value] of Object.entries(payloadArgs)) {
    if (key !== "query" && value !== undefined) body[key] = value;
  }

  let resp: Response;
  try {
    resp = await postJson({
      apiKey,
      forward: ctx?.forward,
      path: "/business-search",
      body,
      label: "Octen Business Search",
      timeoutSec: timeout,
      defaultTimeoutSec: BUSINESS_SEARCH_TIMEOUT_SEC,
    });
  } catch (e) {
    if (e instanceof OctenHttpError) return errorResult(e.message);
    throw e;
  }

  // Octen returns the envelope even on errors (code: 401, 429, etc.),
  // so we read the body regardless of HTTP status.
  let data: any;
  try {
    data = await resp.json();
  } catch (e) {
    // Body reads fail three distinct ways (deadline abort, connection torn
    // down mid-stream, genuinely malformed bytes); bodyReadFailure names
    // which one happened instead of lumping them as a parse error.
    return errorResult(bodyReadFailure("Octen Business Search", resp, e));
  }

  // Envelope-level error: surface code + msg verbatim.
  if (typeof data?.code === "number" && data.code !== 0) {
    return errorResult(
      `Octen Business Search: code=${data.code} msg=${data.msg ?? "(no msg)"}` +
      (data.request_id ? ` request_id=${data.request_id}` : "")
    );
  }

  if (ctx?.output === "json") return jsonResponse("Octen Business Search", resp, data);

  const results = data?.data?.results ?? [];
  const entities = data?.data?.entities ?? [];
  const records: any[] = Array.isArray(data?.data?.records) ? data.data.records : [];
  const meta = data?.meta ?? {};

  if (results.length === 0 && entities.length === 0 && records.length === 0) {
    return { content: [{ type: "text", text: `No business results for "${args.query}".` }] };
  }

  // Cards first: they are what this tool is for, and a model that stops
  // reading after them should already have the answer.
  const blocks = [
    ...entities.map((e: any, i: number) => formatEntity(e, i + 1, entities.length)),
    ...records.map((r, i) => formatRecord(r, i + 1, records.length)),
    ...results.map((r: any, i: number) => formatResult(r, i + 1, results.length)),
  ];
  const text = [...blocks, formatMeta(meta, data?.request_id)].filter(Boolean).join("\n\n---\n\n");

  return { content: [{ type: "text", text }] };
}
