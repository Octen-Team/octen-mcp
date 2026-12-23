/**
 * `search` tool — wraps Octen Search API (https://docs.octen.ai/api-reference/search).
 *
 * Surfaced to the LLM as a web-search tool. Differentiators worth advertising:
 *  - per-result `highlight` (ranked snippet) OR `full_content` (cleaned page body),
 *    each with a token budget so the model controls how much context it pulls back
 *  - domain / text include-exclude filters, a `language` filter (ISO 639-1
 *    codes), and a published/crawled time window
 *    (absolute `start_time`/`end_time` or relative `time_range`)
 *
 * Same envelope (`{code, msg, data, meta}`) and `x-api-key` auth as extract, but
 * note `meta` sits at the TOP level here (sibling of `data`), not under `data`.
 */
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { postJson, OctenHttpError, bodyReadFailure, missingKeyMessage, type HandlerContext } from "./http.js";
import { jsonResponse } from "./output.js";

const API_KEY = process.env.OCTEN_API_KEY;

/**
 * Client-side ceilings applied when the caller passes no `timeout`. Before
 * 0.4.0 an omitted `timeout` meant *no* AbortSignal at all, so a stalled
 * request sat on undici's 300s `headersTimeout` and the agent simply hung.
 * Broad search fans out server-side, so it gets the longer budget.
 */
const SEARCH_TIMEOUT_SEC = 30;
/**
 * Broad search fans out server-side into up to `max_queries` sub-searches. Before 0.4.0 an
 * omitted `timeout` meant no client deadline at all, so such a call had undici's
 * 300s to finish; capping it at the 60s the `timeout` parameter allowed would
 * have failed calls that used to succeed, with no way for the caller to ask for
 * more. The client budget is therefore larger than the parameter's own range,
 * and the range itself is widened below so there is an escape hatch.
 */
const BROAD_SEARCH_TIMEOUT_SEC = 120;
const BROAD_SEARCH_TIMEOUT_MAX_SEC = 300;

/**
 * `user_location` as /search, /search-premier, /broad-search (`search_options`)
 * and /image-search accept it: the shape of `PlaceUserLocation` in the
 * /place-search API reference, and its wording except `country`, which the API
 * refuses when unrecognised.
 */
export const userLocationProperty = {
  type: "object",
  description: "The approximate location of the user.",
  properties: {
    type: { type: "string", enum: ["approximate"], description: "The kind of location. The only accepted value is `approximate`." },
    city: { type: "string", description: "Free text city name." },
    region: { type: "string", description: "Free text region, such as a state or province." },
    country: { type: "string", description: "A two-letter ISO 3166-1 alpha-2 country code, or a country name." },
    timezone: { type: "string", description: "An IANA time zone." },
  },
};

/** Tool advertisement — clients see this in the list-tools response. */
export const searchTool: Tool = {
  name: "search",
  title: "Web Search",
  // Explicit MCP tool annotations: every Octen tool is a read-only query
  // against the open web — it fetches and never mutates external state.
  // Plugin-directory reviews require these three hints on every tool.
  annotations: {
    title: "Web Search",
    readOnlyHint: true,
    openWorldHint: true,
    destructiveHint: false,
  },
  description:
    `Search the live web and return ranked results (title, url, snippet) — fast, fresh, real-time web search for one focused lookup. For news use \`news_search\`; for anything about a company or the people in one — what it does, who runs it, its revenue or share price, what it has announced — use \`business_search\`; when all you need is the URL of a site or docs page you could almost name, use \`pulse_search\`. Pass \`highlight\` to get a ranked snippet per result, or \`full_content\` to pull the cleaned page body inline (heavier — costs more context). Narrow with domain / text include-exclude filters, a \`language\` filter (ISO 639-1 codes), and a time window (published/crawled \`start_time\`/\`end_time\`, or a relative \`time_range\`). Set \`include_images\` to return image URLs per result.

USE FOR a single focused lookup that needs real retrieval and is not already covered by a tool above: one fact, one page, one document you do not already know the address of. If the question spans several independent subtopics, load and use \`broad_search\` instead — a sequence of search calls is slower and gives worse coverage than one fan-out. To read a page you already have the URL for, use \`extract\`.

keywords: web search, search the web, look up, find, check, fact, current information, latest, news, source, url, real-time`,
  inputSchema: {
    type: "object",
    properties: {
      query: {
        type: "string",
        minLength: 1,
        maxLength: 500,
        description: "Non-empty search query. Max 500 chars.",
      },
      result_type: {
        type: "string",
        enum: ["standard", "dynamic"],
        default: "standard",
        description:
          "How results are returned. `standard` returns them as the other " +
          "parameters specify; `dynamic` returns only the relevant ones — up " +
          "to `count` — and adjusts highlight length per result. Default standard.",
      },
      count: {
        type: "integer",
        minimum: 1,
        maximum: 100,
        default: 5,
        description: "Number of results to return (1-100). Default 5.",
      },
      include_domains: {
        type: "array",
        items: { type: "string", maxLength: 60 },
        maxItems: 1200,
        description: "Only return results from these domains (e.g. 'arxiv.org'). Max 1200, each ≤60 chars.",
      },
      exclude_domains: {
        type: "array",
        items: { type: "string", maxLength: 60 },
        maxItems: 1200,
        description: "Drop results from these domains. Max 1200, each ≤60 chars.",
      },
      include_text: {
        type: "array",
        items: { type: "string", maxLength: 30 },
        maxItems: 5,
        description: "Only return results whose content contains all of these strings. Max 5, each ≤30 chars.",
      },
      exclude_text: {
        type: "array",
        items: { type: "string", maxLength: 30 },
        maxItems: 5,
        description: "Drop results whose content contains any of these strings. Max 5, each ≤30 chars.",
      },
      time_basis: {
        type: "string",
        enum: ["auto", "published", "crawled"],
        default: "auto",
        description:
          "Which timestamp the time window filters against: page `published` " +
          "date, last `crawled` date, or `auto`. Default auto.",
      },
      time_range: {
        type: "string",
        enum: ["day", "week", "month", "year", "d", "w", "m", "y"],
        description:
          "Relative time window (e.g. `week`, `month`). Mutually exclusive with " +
          "`start_time`/`end_time` — if both are given, the absolute range wins.",
      },
      start_time: {
        type: "string",
        description: "Lower bound for the time window, ISO 8601 (e.g. '2025-01-01T00:00:00Z').",
      },
      end_time: {
        type: "string",
        description: "Upper bound for the time window, ISO 8601.",
      },
      format: {
        type: "string",
        enum: ["text", "markdown"],
        default: "text",
        description: "Format of returned content. Default text.",
      },
      safesearch: {
        type: "string",
        enum: ["off", "strict"],
        default: "strict",
        description: "Adult-content filter. Default strict.",
      },
      language: {
        type: "array",
        items: {
          type: "string",
          enum: ["ar", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "nl", "pl", "pt", "ru", "th", "tr", "vi", "zh"],
        },
        default: [],
        description: "Languages to filter results by, as ISO 639-1 codes. Empty = no filter.",
      },
      highlight: {
        type: "object",
        description:
          "Return a ranked highlighted snippet per result. Omit to use the server default.",
        properties: {
          enable: { type: "boolean", default: true, description: "Whether to return highlights." },
          max_tokens: {
            type: "integer",
            minimum: 100,
            maximum: 20000,
            default: 512,
            description: "Max tokens per highlight snippet (100-20000).",
          },
        },
      },
      full_content: {
        type: "object",
        description:
          "Return the cleaned full page body per result. Heavier than `highlight` — " +
          "use only when the snippet isn't enough. Omit to use the server default (off).",
        properties: {
          enable: { type: "boolean", default: false, description: "Whether to return full content." },
          max_tokens: {
            type: "integer",
            minimum: 100,
            maximum: 100000,
            default: 2048,
            description: "Max tokens of full content per result (100-100000).",
          },
        },
      },
      include_images: {
        type: "boolean",
        default: false,
        description: "Return image URLs (and a cover image) found on each result page.",
      },
      user_location: userLocationProperty,
      timeout: {
        type: "integer",
        minimum: 1,
        maximum: 60,
        default: SEARCH_TIMEOUT_SEC,
        description: "Request timeout in seconds (1-60). Defaults to 30s if unset.",
      },
    },
    required: ["query"],
  },
};

/**
 * Pick named parameters out of `search`'s schema for a sibling tool.
 *
 * The news and business endpoints take a subset of `search`'s parameters and
 * ignore the rest, so each one names what it supports rather than inheriting
 * whatever `search` grows next. Deriving by omission is what let `news_search`
 * go on advertising `topic` after its endpoint stopped taking it, and would
 * have handed these two every future `search`-only parameter as well.
 *
 * Throws on a name `search` no longer has, so a rename there fails the build
 * instead of quietly shrinking a sibling's schema.
 */
export function sharedSearchProperties(...names: string[]): Record<string, object> {
  const all = (searchTool.inputSchema as { properties: Record<string, object> }).properties;
  const out: Record<string, object> = {};
  for (const name of names) {
    const prop = all[name];
    if (!prop) throw new Error(`search has no \`${name}\` parameter to share`);
    out[name] = prop;
  }
  return out;
}

interface HighlightOptions {
  enable?: boolean;
  max_tokens?: number;
}

interface FullContentOptions {
  enable?: boolean;
  max_tokens?: number;
}

export interface UserLocation {
  type?: "approximate";
  city?: string;
  region?: string;
  country?: string;
  timezone?: string;
}

interface SearchArgs {
  query: string;
  result_type?: "standard" | "dynamic";
  count?: number;
  include_domains?: string[];
  exclude_domains?: string[];
  include_text?: string[];
  exclude_text?: string[];
  time_basis?: "auto" | "published" | "crawled";
  time_range?: "day" | "week" | "month" | "year" | "d" | "w" | "m" | "y";
  start_time?: string;
  end_time?: string;
  format?: "text" | "markdown";
  safesearch?: "off" | "strict";
  language?: string[];
  highlight?: HighlightOptions;
  full_content?: FullContentOptions;
  include_images?: boolean;
  user_location?: UserLocation;
  timeout?: number;
}

/** Handler — POSTs to Octen Search and reshapes the response for the LLM. */
export async function handleSearch(rawArgs: Record<string, unknown>, ctx?: HandlerContext): Promise<CallToolResult> {
  const args = rawArgs as unknown as SearchArgs;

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

  // Drop undefined fields so server defaults apply.
  const body: Record<string, unknown> = { query: payloadArgs.query };
  for (const [key, value] of Object.entries(payloadArgs)) {
    if (key !== "query" && value !== undefined) body[key] = value;
  }

  let resp: Response;
  try {
    resp = await postJson({
      apiKey,
      forward: ctx?.forward,
      path: "/search",
      body,
      label: "Octen Search",
      timeoutSec: timeout,
      defaultTimeoutSec: SEARCH_TIMEOUT_SEC,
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
    return errorResult(bodyReadFailure(`Octen Search`, resp, e));
  }

  // Envelope-level error: surface code + msg verbatim.
  if (typeof data?.code === "number" && data.code !== 0) {
    return errorResult(
      `Octen Search: code=${data.code} msg=${data.msg ?? "(no msg)"}` +
      (data.request_id ? ` request_id=${data.request_id}` : "")
    );
  }

  if (ctx?.output === "json") return jsonResponse("Octen Search", resp, data);

  // `meta` is top-level (sibling of `data`), as it is on extract.
  const results = data?.data?.results ?? [];
  const meta = data?.meta ?? {};
  const total = results.length;

  if (total === 0) {
    return { content: [{ type: "text", text: `No results for "${args.query}".` }] };
  }

  const blocks = results.map((r: any, i: number) => formatResult(r, i + 1, total));
  const metaLine = formatMeta(meta, data?.request_id);
  const text = [...blocks, metaLine].filter(Boolean).join("\n\n---\n\n");

  return { content: [{ type: "text", text }] };
}


/**
 * `broad_search` tool — wraps Octen Broad Search (POST /broad-search).
 *
 * Decomposes the query into up to `max_queries` related sub-queries, runs them
 * concurrently, and returns results grouped by sub-query and deduplicated across groups.
 * Params are flattened: the same per-result options as `search` plus
 * `max_queries`; the handler nests the search options under `search_options`
 * before POSTing.
 */
const { timeout: _omitBroadTimeout, ...broadBaseProperties } =
  (searchTool.inputSchema as any).properties as Record<string, object>;
const { query: broadQueryProp, ...broadOptionProperties } = broadBaseProperties;

export const broadSearchTool: Tool = {
  name: "broad_search",
  title: "Broad Search",
  annotations: {
    title: "Broad Search",
    readOnlyHint: true,
    openWorldHint: true,
    destructiveHint: false,
  },
  description:
    `Search the web across many angles in one call — for comparisons, research, surveys, and questions with several distinct parts. Expands your question into multiple sub-queries and runs them concurrently.

USE WHEN the question has multiple distinct parts or entities that one search cannot cover:
  - comparing vendors / products / pricing across many sources
  - literature reviews, market or landscape surveys
  - open-ended "what are the options for X" / "how do people solve Y"
  - a question that clearly decomposes into 3+ independent sub-questions
  - multi-angle questions about recent events ("what shipped across the industry this month") — do NOT loop news_search

DO NOT USE for anything another tool answers directly — fanning out costs Nx and returns pages where those return the answer:
  - a single fact, entity, or document → use \`search\`
  - a company or the people in one, including its financials → use \`business_search\`
  - news or recent events on a *single* topic → use \`news_search\` (multi-angle is the exception above)
  - a real-world place, address, opening hours → use \`place_search\`
  - the URL of a site or docs page you could almost name → use \`pulse_search\`
  - images or videos → use \`image_search\` / \`video_search\`
  - re-running a disappointing search → do NOT call broad_search twice; follow up with a targeted \`search\` or \`extract\` on the specific gaps
  - reading a page you already have the URL for → use \`extract\`
  - a straight A-vs-B comparison of two known entities → two targeted \`search\` calls are cheaper and more controllable

COST: fans out into up to \`max_queries\` concurrent searches — roughly Nx the cost and notably higher latency than a single \`search\`. When in doubt, prefer \`search\`.

QUERY: pass one natural-language question (max 500 chars). Resolve pronouns and references from the conversation first — "how does it compare to the other one" is a useless query. Do NOT pre-split into sub-queries; that is this tool's job. Per-sub-query options (count, \`language\` filter, domain / text filters, time window, highlight / full_content, media) match \`search\` and apply to every sub-query, except that \`count\` defaults to 10.

RESULTS are grouped by sub-query. A page returned by several sub-queries appears only in the first group that returned it, so a group can hold fewer results than \`count\`, or none.

For a single focused lookup use \`search\`; to read a specific page use \`extract\`. Reach for this one only when no single tool above covers the question.

keywords: web search, search the web, look up, find information, research, compare, comparison, versus, alternatives, options, landscape, survey, market research, pricing, latest, current information, multi-part question`,
  inputSchema: {
    type: "object",
    properties: {
      query: broadQueryProp,
      max_queries: {
        type: "integer",
        minimum: 1,
        maximum: 30,
        default: 10,
        description:
          "Upper bound on the number of sub-queries, not a target (1-30). Default 10. " +
          "The number actually run depends on how many separate pieces of information the question needs.",
      },
      ...broadOptionProperties,
      count: {
        ...broadOptionProperties.count,
        default: 10,
        description: "Number of results to return (1-100). Default 10.",
      },
      timeout: {
        type: "integer",
        minimum: 1,
        maximum: 300,
        default: BROAD_SEARCH_TIMEOUT_SEC,
        description:
          "Request timeout in seconds (1-300). Defaults to 120s if unset. " +
          "Raise it for large `max_queries` surveys, which legitimately take longer.",
      },
    },
    required: ["query"],
  },
};

interface BroadSearchArgs extends SearchArgs {
  max_queries?: number;
}

/** Handler — POSTs to Octen Broad Search and reshapes the grouped response. */
export async function handleBroadSearch(rawArgs: Record<string, unknown>, ctx?: HandlerContext): Promise<CallToolResult> {
  const args = rawArgs as unknown as BroadSearchArgs;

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

  // `timeout` is an HTTP-client concern; `query` and `max_queries` stay at the
  // top level, everything else is nested under `search_options`.
  const { timeout, max_queries, query, ...rest } = args;
  const searchOptions: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rest)) {
    if (value !== undefined) searchOptions[key] = value;
  }

  const body: Record<string, unknown> = { query };
  if (max_queries !== undefined) body.max_queries = max_queries;
  if (Object.keys(searchOptions).length > 0) body.search_options = searchOptions;

  let resp: Response;
  try {
    resp = await postJson({
      apiKey,
      forward: ctx?.forward,
      path: "/broad-search",
      body,
      label: "Octen Broad Search",
      timeoutSec: timeout,
      defaultTimeoutSec: BROAD_SEARCH_TIMEOUT_SEC,
      canRaiseTimeout: BROAD_SEARCH_TIMEOUT_SEC < BROAD_SEARCH_TIMEOUT_MAX_SEC,
    });
  } catch (e) {
    if (e instanceof OctenHttpError) return errorResult(e.message);
    throw e;
  }

  let data: any;
  try {
    data = await resp.json();
  } catch (e) {
    // Body reads fail three distinct ways (deadline abort, connection torn
    // down mid-stream, genuinely malformed bytes); bodyReadFailure names
    // which one happened instead of lumping them as a parse error.
    return errorResult(bodyReadFailure(`Octen Broad Search`, resp, e));
  }

  if (typeof data?.code === "number" && data.code !== 0) {
    return errorResult(
      `Octen Broad Search: code=${data.code} msg=${data.msg ?? "(no msg)"}` +
      (data.request_id ? ` request_id=${data.request_id}` : "")
    );
  }

  if (ctx?.output === "json") return jsonResponse("Octen Broad Search", resp, data);

  const groups: any[] = data?.data?.search_results ?? [];
  const queries: string[] = data?.data?.queries ?? [];
  const meta = data?.meta ?? {};

  if (groups.length === 0) {
    return { content: [{ type: "text", text: `No results for "${args.query}".` }] };
  }

  const header = queries.length
    ? `Decomposed into ${queries.length} sub-quer${queries.length === 1 ? "y" : "ies"}: ${queries.join(" · ")}`
    : "";
  const blocks = groups.map((g: any, gi: number) => {
    const sub = g?.query ?? `sub-query ${gi + 1}`;
    const results: any[] = Array.isArray(g?.results) ? g.results : [];
    const inner = results.length
      ? results.map((r: any, i: number) => formatResult(r, i + 1, results.length)).join("\n\n---\n\n")
      : "_No results._";
    return `# Sub-query: ${sub}\n\n${inner}`;
  });
  const metaLine = formatMeta(meta, data?.request_id);
  const text = [header, ...blocks, metaLine].filter(Boolean).join("\n\n---\n\n");

  return { content: [{ type: "text", text }] };
}

/**
 * How many media URLs to print per result before summarising the rest.
 *
 * A caller who sets `include_images` wants the URLs, so printing only a count
 * — which is what this did — returns nothing they can act on. But the arrays
 * are not small: one measured result carried 101 images, and pasting all of
 * them into a model's context costs more than the answer is worth. So: list a
 * usable number, then say plainly how many were left out. Truncating silently
 * would trade one useless output for another.
 */
const MEDIA_LIST_LIMIT = 10;

/**
 * One media entry as `url — description`.
 *
 * The caption is not decoration: on news results it carries what was
 * photographed, where, when, and the photographer's credit, which is often
 * more of what the caller wanted than the URL itself. Dropping it leaves a
 * bare link the model cannot say anything about.
 */
export function formatMediaItem(m: { url: string; description?: unknown }): string {
  const caption = typeof m.description === "string" ? m.description.trim() : "";
  return caption === "" ? m.url : `${m.url} — ${caption}`;
}

/** `[{url, description}]` → markdown lines, capped and honest about the cap. */
export function formatMediaList(label: string, items: unknown): string[] {
  if (!Array.isArray(items) || items.length === 0) return [];
  const entries = items
    .filter((m): m is { url: string; description?: unknown } =>
      typeof (m as { url?: unknown })?.url === "string" && (m as { url: string }).url !== "");
  if (entries.length === 0) return [];

  const shown = entries.slice(0, MEDIA_LIST_LIMIT);
  const head = entries.length > shown.length
    ? `**${label}:** ${entries.length} — first ${shown.length}:`
    : `**${label}:** ${entries.length}`;
  return [head, ...shown.map((m) => `- ${formatMediaItem(m)}`)];
}

/**
 * The entries of a result list that a renderer can be handed.
 *
 * `formatResult` reads fields off each entry, so one `null` among twenty
 * results throws and takes the other nineteen with it; a list that is not a
 * list throws before the first. Neither is a shape the API documents, and
 * neither should cost the caller the results that did arrive.
 */
export function resultEntries(list: unknown): any[] {
  if (!Array.isArray(list)) return [];
  return list.filter((r) => typeof r === "object" && r !== null && !Array.isArray(r));
}

/**
 * Render each entry, and let one that throws cost only itself.
 *
 * `resultEntries` removes what is not an object; this covers what is an object
 * and still cannot be rendered. An object where a string belongs is usually
 * harmless, but one that cannot be converted to a string throws inside the
 * renderer, and without a guard per entry that single throw discards every
 * valid result beside it. The failed entry keeps its place in the numbering
 * and says what happened, so the caller is told something was dropped rather
 * than left to notice a gap.
 */
export function renderEach(
  entries: any[],
  noun: string,
  render: (entry: any, idx: number, total: number) => string,
): string[] {
  return entries.map((entry, i) => {
    try {
      return render(entry, i + 1, entries.length);
    } catch {
      return `## ${noun} ${i + 1}/${entries.length}: (malformed entry — could not be rendered)`;
    }
  });
}

export function formatResult(r: any, idx: number, total: number): string {
  const lines: string[] = [`## Result ${idx}/${total}: ${r.title ?? "(untitled)"}`];
  if (r.url) lines.push(r.url);
  if (r.authors) lines.push(`**Authors:** ${r.authors}`);
  if (r.time_published) lines.push(`**Published:** ${r.time_published}`);
  if (r.time_last_crawled) lines.push(`**Last crawled:** ${r.time_last_crawled}`);
  if (r.favicon) lines.push(`**Favicon:** ${r.favicon}`);
  // `cover_image` is `{url, description}`, not a string — interpolating the
  // object printed `**Cover image:** [object Object]` on every result that had
  // one. `extract.ts` had this right; this copy did not.
  if (r.cover_image?.url) lines.push(`**Cover image:** ${formatMediaItem(r.cover_image)}`);
  lines.push(...formatMediaList("Images", r.images));
  // No `include_videos` parameter — the API reference does not document one for
  // search, so we do not advertise it. The renderer stays: if a response ever
  // carries `videos` anyway, dropping them silently is the bug this block was
  // written to fix.
  lines.push(...formatMediaList("Videos", r.videos));

  if (typeof r.highlight === "string" && r.highlight.length > 0) {
    lines.push(`\n### Highlight\n${r.highlight}`);
  }
  if (typeof r.full_content === "string" && r.full_content.length > 0) {
    lines.push(`\n### Content\n${r.full_content}`);
  }

  return lines.join("\n");
}

export function formatMeta(meta: any, requestId: string | undefined): string {
  const parts: string[] = [];
  const u = meta?.usage;
  if (u && typeof u === "object") {
    for (const [k, v] of Object.entries(u)) {
      if (typeof v === "number") parts.push(`${k}: ${v}`);
    }
  }
  const lat = meta?.latency;
  if (typeof lat === "number") parts.push(`latency_ms: ${lat}`);
  else if (lat && typeof lat === "object" && typeof lat.total === "number") parts.push(`latency_ms: ${lat.total}`);
  if (meta?.warning) parts.push(`warning: ${meta.warning}`);
  if (requestId) parts.push(`request_id: ${requestId}`);
  return parts.length ? `_${parts.join(" · ")}_` : "";
}

export function errorResult(msg: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: msg }] };
}
