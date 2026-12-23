/**
 * `extract` tool — wraps Octen Extract API (https://docs.octen.ai/api-reference/extract).
 *
 * Differentiators worth surfacing to the LLM so it picks this tool when
 * appropriate:
 *  - query-driven highlights (returns the most relevant snippet per URL)
 *  - page_structure ({primary, secondary}) — typology of the page itself
 *  - category ({primary, secondary})       — topical classification
 */
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { requestJson, OctenHttpError, bodyReadFailure, missingKeyMessage, nonEnvelopeFailure, type HandlerContext } from "./http.js";
import { jsonResponse } from "./output.js";
import { acquireHtmlSlot, releaseWhenSettled, HTML_BUSY_MESSAGE } from "./htmlGate.js";
import { formatMediaList, formatMediaItem } from "./search.js";

const API_KEY = process.env.OCTEN_API_KEY;

/**
 * `timeout` here is the *server-side, per-URL* fetch budget (it travels in the
 * request body), so it cannot double as the client ceiling: a 20-URL call can
 * legitimately outlast it. We allow the per-URL budget plus headroom for the
 * server's own fan-out, bounded so a wedged request still fails eventually.
 */
const EXTRACT_SERVER_TIMEOUT_DEFAULT_SEC = 30;
const EXTRACT_TIMEOUT_MAX_SEC = 60;   // schema maximum for `timeout`
const EXTRACT_CLIENT_HEADROOM_SEC = 90;
// `advanced` renders in a real browser and `auto` may escalate to it, so both
// get more headroom. Sized so the ceiling reaches the cap exactly at the
// `timeout` maximum — raising `timeout` still raises it all the way there.
const EXTRACT_ADVANCED_CLIENT_HEADROOM_SEC = 120;
const EXTRACT_CLIENT_TIMEOUT_CAP_SEC = 180;
const EXTRACT_MAX_LINKS_MIN = 1;
const EXTRACT_MAX_LINKS_MAX = 1000;
const HTML_TYPES = ["raw", "sanitized"];
/** An inline logo is a data URI of any size; a longer string is described, not printed. */
const BRAND_STRING_MAX_CHARS = 10_000;

/** Tool advertisement — clients see this in the list-tools response. */
export const extractTool: Tool = {
  name: "extract",
  title: "URL Extract",
  // Explicit MCP tool annotations: every Octen tool is a read-only query
  // against the open web — it fetches and never mutates external state.
  // Plugin-directory reviews require these three hints on every tool.
  annotations: {
    title: "URL Extract",
    readOnlyHint: true,
    openWorldHint: true,
    destructiveHint: false,
  },
  description:
    `Read one or more web pages by URL and return clean, LLM-ready content (markdown or text). By default (no \`query\`) it returns each page's full content — this is what you want in almost all cases. Only pass \`query\` when the user explicitly asks to fetch relevance-ranked snippets for a specific topic; doing so returns highlights INSTEAD of the full body, so the content will be partial. Every result also includes a \`category\` (topical) and \`page_structure\` (typology) classification. Set \`include_brand\` to also get the site's brand: name, logo, colors and fonts. Bare hosts like 'octen.ai' are auto-normalized to https. Cached when fresh.

Pick \`mode\` by how hard the URLs are: ordinary sites → standard (or omit), known hard sites → advanced, mixed/unsure → auto. If a standard result failed or came back empty/skeletal, retry just those URLs with mode "advanced".

Use this when you already have the URL(s). To find pages first, use \`search\` or \`broad_search\`.

keywords: read page, fetch url, scrape, page content, article text, parse webpage, extract, read article, url content, open link, brand logo, brand colors, brand fonts`,
  inputSchema: {
    type: "object",
    properties: {
      urls: {
        type: "array",
        items: { type: "string", maxLength: 2048 },
        minItems: 1,
        maxItems: 20,
        description: "URLs to extract. 1-20 per call, each ≤2048 chars. Bare hosts ok.",
      },
      query: {
        type: "string",
        maxLength: 500,
        description:
          "Optional — leave UNSET in the normal case. When unset, each result " +
          "returns the page's `full_content` (the complete text). Only set this " +
          "when the user explicitly wants relevance-ranked snippets for a " +
          "specific query/topic: setting it makes each result return " +
          "`highlights` (ranked excerpts) and OMIT `full_content`, so the page " +
          "body will be incomplete. Do not pass it just to focus a normal fetch.",
      },
      max_age_seconds: {
        type: "integer",
        minimum: 300,
        maximum: 31536000,
        default: 86400,
        description:
          "Maximum age of cached content in seconds. Default 24h. Lower this " +
          "for time-sensitive pages (news / prices).",
      },
      format: {
        type: "string",
        enum: ["markdown", "text"],
        default: "markdown",
        description: "Output format. Default markdown.",
      },
      timeout: {
        type: "integer",
        minimum: 1,
        maximum: 60,
        default: 30,
        description: "Per-URL timeout in seconds (1-60).",
      },
      include_images: { type: "boolean", default: false, description: "Return image resources found on each page (also enables `cover_image` when the page has one)." },
      include_videos: { type: "boolean", default: false, description: "Return video URLs found on each page." },
      include_audio:  { type: "boolean", default: false, description: "Return audio URLs found on each page." },
      // No `default`: an omitted mode must stay omitted so the API applies its
      // own (standard). A schema default is one some clients fill in themselves.
      mode: {
        type: "string",
        enum: ["standard", "advanced", "auto"],
        description:
          "Extraction mode; omitted means standard. " +
          "standard: fastest, cheapest; right for news, blogs, docs, product and static pages. " +
          "On login-walled, JS-heavy or anti-bot sites it may return empty or skeletal content yet still report success. " +
          "advanced: highest success rate (real browser, stronger anti-bot), slower, 2.5x price; for anti-bot/WAF sites, " +
          "JS-heavy SPAs, social (Reddit, X, LinkedIn), academic (ResearchGate), dynamically loaded content. " +
          "auto: picks per URL, escalating to advanced only where needed, billed per mode used; for mixed batches. " +
          "With advanced/auto, raise `timeout` (e.g. 60). Each result's resolved_mode is the mode actually used.",
      },
      include_links: {
        type: "object",
        description:
          "Return links found on each page — to discover a site's pages or follow outbound references. " +
          "`{}` uses the defaults. Each link carries is_external.",
        properties: {
          scope: {
            type: "string",
            enum: ["prefer_internal", "prefer_external"],
            description:
              "Which links are listed first (page order kept within each group). " +
              "prefer_internal (default): same-site first; prefer_external: other registered domains first.",
          },
          max_links: {
            type: "integer",
            minimum: EXTRACT_MAX_LINKS_MIN,
            maximum: EXTRACT_MAX_LINKS_MAX,
            description: "Maximum links per page, 1-1000. Default 200.",
          },
        },
      },
      // No `default` on `type`, for the same reason as `mode`.
      include_html: {
        type: "object",
        description:
          "Pass an object to also return each page's HTML: `{}` for the HTML as fetched, " +
          "`{\"type\": \"sanitized\"}` for it without scripts (smaller). Omit it otherwise. " +
          "Present only on successful results for HTML pages; at most 10MB per page, longer HTML is truncated from the end. " +
          "Use it only when you need the page source (markup, CSS class names, meta tags, embedded data): " +
          "it can be very large, and `full_content` already has the page text.",
        properties: {
          type: {
            type: "string",
            enum: HTML_TYPES,
            description:
              "raw (default): the HTML as fetched, including scripts and the data inside them. " +
              "sanitized: scripts and script-related content such as inline event handlers removed, everything else kept.",
          },
        },
      },
      // A switch here, sent as the API's `{}`: it has no options, and some clients
      // handle an object parameter without `properties` badly.
      include_brand: {
        type: "boolean",
        default: false,
        description:
          "Return the brand detected on each page: name, logo, colors, fonts and light or dark color scheme. " +
          "Detection can take longer, so raise `timeout` (e.g. 60). Pages with no brand detected are named in the warning.",
      },
    },
    required: ["urls"],
  },
};

interface ExtractArgs {
  urls: string[];
  query?: string;
  max_age_seconds?: number;
  format?: "markdown" | "text";
  timeout?: number;
  include_images?: boolean;
  include_videos?: boolean;
  include_audio?: boolean;
  mode?: "standard" | "advanced" | "auto";
  include_links?: { scope?: "prefer_internal" | "prefer_external"; max_links?: number };
  include_html?: { type?: "raw" | "sanitized" };
  include_brand?: boolean;
}

/** Handler — POSTs to Octen Extract and reshapes the response for the LLM. */
export async function handleExtract(rawArgs: Record<string, unknown>, ctx?: HandlerContext): Promise<CallToolResult> {
  const args = rawArgs as unknown as ExtractArgs;

  if (!Array.isArray(args.urls) || args.urls.length === 0) {
    return errorResult("`urls` must be a non-empty array of strings");
  }
  // `include_links` must be an object, and unlike `timeout` the API rejects an
  // out-of-range `max_links` with a 400 instead of clamping it, so refuse both
  // here with a sentence naming the field. The schema validator already
  // enforces these on every transport; this guard covers direct in-process
  // callers, which bypass it.
  const links = args.include_links as unknown;
  if (links !== undefined && (links === null || typeof links !== "object" || Array.isArray(links))) {
    return errorResult(`\`include_links\` must be an object (\`{}\` uses the defaults), got ${JSON.stringify(links)}`);
  }
  const maxLinks = args.include_links?.max_links;
  if (maxLinks !== undefined &&
      (!Number.isInteger(maxLinks) || maxLinks < EXTRACT_MAX_LINKS_MIN || maxLinks > EXTRACT_MAX_LINKS_MAX)) {
    return errorResult(
      `\`include_links.max_links\` must be an integer from ${EXTRACT_MAX_LINKS_MIN} to ${EXTRACT_MAX_LINKS_MAX}, got ${JSON.stringify(maxLinks)}`
    );
  }

  // Same reason as `include_links`: covers direct callers that skip the schema validator.
  const html = args.include_html as unknown;
  if (html !== undefined && (html === null || typeof html !== "object" || Array.isArray(html) ||
      ("type" in html && !HTML_TYPES.includes((html as { type: unknown }).type as string)))) {
    return errorResult(`\`include_html\` must be an object whose \`type\`, if given, is "raw" or "sanitized" (\`{}\` means raw), got ${JSON.stringify(html)}`);
  }
  if (args.include_brand !== undefined && typeof args.include_brand !== "boolean") {
    return errorResult(`\`include_brand\` must be true or false, got ${JSON.stringify(args.include_brand)}`);
  }
  // A 10 MB page adds about 300 MB at peak in this process; several in one response can exhaust the heap.
  if (html !== undefined && ctx?.transport === "http" && Array.isArray(args.urls) && args.urls.length > 1) {
    return errorResult(`On this server, \`include_html\` takes one URL per call (got ${args.urls.length}): call extract once per URL to get each page's HTML.`);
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

  // Drop undefined fields so server defaults apply.
  const body: Record<string, unknown> = { urls: args.urls };
  if (args.query !== undefined)           body.query = args.query;
  if (args.max_age_seconds !== undefined) body.max_age_seconds = args.max_age_seconds;
  if (args.format !== undefined)          body.format = args.format;
  if (args.timeout !== undefined)         body.timeout = args.timeout;
  if (args.include_images !== undefined)  body.include_images = args.include_images;
  if (args.include_videos !== undefined)  body.include_videos = args.include_videos;
  if (args.include_audio !== undefined)   body.include_audio = args.include_audio;
  if (args.mode !== undefined)            body.mode = args.mode;
  if (args.include_links !== undefined)   body.include_links = args.include_links;
  if (args.include_html !== undefined)    body.include_html = args.include_html;
  if (args.include_brand)                 body.include_brand = {};

  if (args.include_html === undefined || ctx?.transport !== "http") return dispatch(args, body, apiKey, ctx);
  const send = ctx.sendProgress;
  const slot = await acquireHtmlSlot(ctx.signal, send && ((count, sec) => {
    void send(count, `Waiting for another include_html extract on this server to finish (${sec}s)`).catch(() => {});
  }));
  if (!slot.ok) {
    return errorResult(slot.reason === "timeout" ? HTML_BUSY_MESSAGE : "Octen Extract: cancelled before the request was sent");
  }
  try {
    return await dispatch(args, body, apiKey, ctx);
  } finally {
    releaseWhenSettled(slot.release, ctx.responseSettled, ctx.closeResponse);
  }
}

/** Send the request and shape the response; everything after the argument checks. */
async function dispatch(
  args: ExtractArgs, body: Record<string, unknown>, apiKey: string, ctx: HandlerContext | undefined,
): Promise<CallToolResult> {
  const perUrlSec = args.timeout ?? EXTRACT_SERVER_TIMEOUT_DEFAULT_SEC;
  const headroomSec = args.mode === "advanced" || args.mode === "auto"
    ? EXTRACT_ADVANCED_CLIENT_HEADROOM_SEC
    : EXTRACT_CLIENT_HEADROOM_SEC;

  let resp: Response;
  try {
    resp = await requestJson({
      method: "POST",
      retry: "read",
      signal: ctx?.signal,
      apiKey,
      forward: ctx?.forward,
      path: "/extract",
      body,
      label: "Octen Extract",
      defaultTimeoutSec: Math.min(EXTRACT_CLIENT_TIMEOUT_CAP_SEC, perUrlSec + headroomSec),
      // The ceiling derives from the per-URL budget, so raising `timeout` does
      // raise it — but only while `timeout` is below its own schema maximum.
      canRaiseTimeout: perUrlSec < EXTRACT_TIMEOUT_MAX_SEC,
    });
  } catch (e) {
    if (e instanceof OctenHttpError) return errorResult(e.message);
    throw e;
  }

  // Octen returns the envelope even on errors (code: 401, 429, etc.),
  // so we read the body regardless of HTTP status.
  // JSON output with HTML returns the upstream text as is: one fewer copy of a body that can reach 50 MiB.
  const passRaw = ctx?.output === "json" && args.include_html !== undefined;
  let data: any;
  let raw: string | undefined;
  try {
    if (passRaw) {
      raw = await resp.text();
      data = JSON.parse(raw);
    } else {
      data = await resp.json();
    }
  } catch (e) {
    // Body reads fail three distinct ways (deadline abort, connection torn
    // down mid-stream, genuinely malformed bytes); bodyReadFailure names
    // which one happened instead of lumping them as a parse error.
    return errorResult(bodyReadFailure(`Octen Extract`, resp, e));
  }

  // Envelope-level error: surface code + msg verbatim.
  if (typeof data?.code === "number" && data.code !== 0) {
    return errorResult(
      `Octen Extract: code=${data.code} msg=${data.msg ?? "(no msg)"}` +
      (data.request_id ? ` request_id=${data.request_id}` : "")
    );
  }

  if (ctx?.output === "json") {
    if (raw === undefined) return jsonResponse("Octen Extract", resp, data);
    const outage = nonEnvelopeFailure("Octen Extract", resp, data);
    return outage ? errorResult(outage) : { content: [{ type: "text", text: raw }] };
  }

  // Format each result as readable markdown so the LLM can use it directly,
  // without a separate huge JSON dump (which previously made models reach for
  // jq / file_search just to extract a title).
  const results = data?.data?.results ?? [];
  // `meta` is top-level (sibling of `data`), as on search. Reading it from
  // `data.meta` silently dropped usage, latency and the billing warning.
  const meta = data?.meta ?? {};
  const total = results.length;

  const blocks = results.map((r: any, i: number) => formatResult(r, i + 1, total));
  const metaLine = formatMeta(meta, data?.request_id);
  const text = [...blocks, metaLine].filter(Boolean).join("\n\n---\n\n");

  return { content: [{ type: "text", text }] };
}

function formatResult(r: any, idx: number, total: number): string {
  const head = `## Result ${idx}/${total}: ${r.url}`;

  if (r.status === "failed") {
    return [
      head,
      `**Status:** failed`,
      `**Error:** ${r.error_message ?? "(no message)"}`,
    ].join("\n");
  }

  const lines: string[] = [head, `**Status:** success`];
  // The mode actually used, which can differ from the one requested (auto
  // picks per URL; advanced can resolve to standard).
  if (r.resolved_mode) lines.push(`**Mode:** ${r.resolved_mode}`);
  if (r.title) lines.push(`**Title:** ${r.title}`);
  const cat = r.category?.primary;
  if (cat) lines.push(`**Category:** ${cat}${r.category?.secondary ? " / " + r.category.secondary : ""}`);
  const ps = r.page_structure?.primary;
  if (ps) lines.push(`**Page structure:** ${ps}${r.page_structure?.secondary ? " / " + r.page_structure.secondary : ""}`);
  if (r.time_published) lines.push(`**Published:** ${r.time_published}`);
  if (r.time_last_crawled) lines.push(`**Last crawled:** ${r.time_last_crawled}`);
  if (r.favicon) lines.push(`**Favicon:** ${r.favicon}`);
  if (r.cover_image?.url) lines.push(`**Cover image:** ${formatMediaItem(r.cover_image)}`);
  // Same renderer as search, imported rather than reimplemented: this whole
  // defect began as two copies of the media block drifting apart — the copy
  // here handled `cover_image` correctly while the one in search did not.
  lines.push(...formatMediaList("Images", r.images));
  lines.push(...formatMediaList("Videos", r.videos));
  lines.push(...formatMediaList("Audio", r.audio));
  lines.push(...formatBrand(r.brand));

  // Content body: highlights (if query supplied) take precedence, else full_content.
  if (Array.isArray(r.highlights) && r.highlights.length) {
    const items = r.highlights.map((h: string, i: number) => `${i + 1}. ${h}`).join("\n\n");
    lines.push(`\n### Highlights\n${items}`);
  } else if (typeof r.full_content === "string" && r.full_content.length > 0) {
    lines.push(`\n### Content\n${r.full_content}`);
  }
  lines.push(...formatLinks(r.links));
  lines.push(...formatHtml(r.html));

  return lines.join("\n");
}

/** `brand` as the API returned it, on one line: JSON escapes line breaks, so page text cannot forge a result. */
function formatBrand(brand: unknown): string[] {
  if (typeof brand !== "object" || brand === null || Array.isArray(brand) || Object.keys(brand).length === 0) return [];
  const json = JSON.stringify(brand, (_key, v) =>
    typeof v === "string" && v.length > BRAND_STRING_MAX_CHARS ? `(${v.length} characters, not shown)` : v);
  return [`\n### Brand\n${json}`];
}

/** `html.content` verbatim in a fenced block; no MCP-side cap, the API already limits it. */
function formatHtml(html: unknown): string[] {
  const content = (html as { content?: unknown } | null | undefined)?.content;
  if (typeof content !== "string" || content === "") return [];
  // A backtick fence longer than any backtick run inside cannot be closed by the page (CommonMark).
  let longestRun = 0;
  for (let i = 0, run = 0; i < content.length; i++) {
    run = content.charCodeAt(i) === 96 ? run + 1 : 0;
    if (run > longestRun) longestRun = run;
  }
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  const body = /[\r\n]$/.test(content) ? content : `${content}\n`;
  return [`\n### HTML (${content.length} characters)`, `${fence}html\n${body}${fence}`];
}

/** `links[]` as a list; the count is capped upstream by `max_links`, so all are shown. */
function formatLinks(links: unknown): string[] {
  if (!Array.isArray(links)) return [];
  // Page-supplied text lands in our markdown, so neither field may carry a
  // line break: an anchor like "\n\n---\n\n## Result 2/2: …" would otherwise
  // forge a result boundary. A URL with whitespace in it is not a URL.
  const entries = links.filter((l: any) => typeof l?.url === "string" && l.url !== "" && !/\s/.test(l.url));
  if (entries.length === 0) return [];
  const items = entries.map((l: any) => {
    const anchor = typeof l.anchor_text === "string" ? l.anchor_text.replace(/\s+/g, " ").trim() : "";
    return `- ${l.url}${anchor ? ` — ${anchor}` : ""}${l.is_external === true ? " (external)" : ""}`;
  });
  return [`\n### Links (${entries.length})`, ...items];
}

function formatMeta(meta: any, requestId: string | undefined): string {
  const parts: string[] = [];
  const u = meta?.usage;
  if (u) {
    if (typeof u.total_urls === "number") parts.push(`total_urls: ${u.total_urls}`);
    if (typeof u.successful_urls === "number") parts.push(`successful_urls: ${u.successful_urls}`);
    // Authoritative for billing — summing per-result resolved_mode is not.
    const byMode = u.successful_by_mode;
    if (byMode && (typeof byMode.standard_urls === "number" || typeof byMode.advanced_urls === "number")) {
      parts.push(`billed: standard ${byMode.standard_urls ?? 0}, advanced ${byMode.advanced_urls ?? 0}`);
    }
  }
  if (typeof meta?.latency === "number") parts.push(`latency_ms: ${meta.latency}`);
  if (meta?.warning) parts.push(`warning: ${meta.warning}`);
  if (requestId) parts.push(`request_id: ${requestId}`);
  return parts.length ? `_${parts.join(" · ")}_` : "";
}

function errorResult(msg: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: msg }] };
}