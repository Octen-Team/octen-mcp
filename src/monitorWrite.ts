/**
 * Monitor writes, controlled by tier: every write tool is annotated for the
 * client's approval; create checks for duplicates on the server; only the
 * irreversible delete needs a signed token from `monitor_preview`.
 */
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

import { fingerprintOf, issueToken, verifyToken } from "./confirm.js";
import { missingKeyMessage, type HandlerContext } from "./http.js";
import { encodeId, monitorCall } from "./monitorApi.js";
import { estimateCost, scheduleProblem } from "./monitorPricing.js";
import { renderMonitor } from "./monitorRender.js";
import { validateArgs } from "./validate.js";

const LABEL = "Octen Monitor";
const ACCOUNT_LIMIT = 30;
const MAX_LIST_PAGES = 20;

const err = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });
const ok = (text: string): CallToolResult => ({ content: [{ type: "text", text }] });

// ---- schemas -------------------------------------------------------------

const outputSchema = {
  type: "array",
  maxItems: 20,
  description: "Fields to extract from each result or page.",
  items: {
    type: "object",
    properties: {
      field_name: { type: "string", maxLength: 64 },
      field_type: { type: "string", enum: ["string", "number", "boolean"] },
      field_desc: { type: "string", maxLength: 500 },
    },
    required: ["field_name", "field_type"],
  },
};
const domains = { type: "array", maxItems: 1200, items: { type: "string", maxLength: 60 } };
const topicProps = {
  query: { type: "string", maxLength: 500, description: "What to watch for, in plain words." },
  include_domains: domains,
  exclude_domains: domains,
  highlight: { type: "object", properties: { enable: { type: "boolean" }, max_tokens: { type: "integer", minimum: 100, maximum: 20000 } } },
  full_content: { type: "object", properties: { enable: { type: "boolean" }, max_tokens: { type: "integer", minimum: 100, maximum: 100000 } } },
  include_images: { type: "boolean" },
  output_schema: outputSchema,
};
const pageProps = {
  urls: { type: "array", minItems: 1, maxItems: 10, items: { type: "string", maxLength: 2048 }, description: "Pages to watch (up to 10)." },
  output_schema: outputSchema,
};
export const sharedSettingProps = {
  name: { type: "string", maxLength: 256 },
  condition: { type: "string", maxLength: 1000, description: "When a change counts, in plain words; omit to record every new result or change." },
  schedule: {
    type: "object",
    description: "interval (5m-59m, 1h-100h or 1d-30d; default 1h) or cron (runs at least 5 minutes apart) with timezone.",
    properties: { interval: { type: "string" }, cron: { type: "string" }, timezone: { type: "string" } },
  },
  email: {
    type: "object",
    properties: { to: { type: "array", minItems: 1, maxItems: 5, items: { type: "string" } } },
    required: ["to"],
  },
  metadata: { type: "object", maxProperties: 8, additionalProperties: { type: "string", maxLength: 512 } },
};
export const confirmTokenProp = {
  confirm_token: { type: "string", description: "From monitor_preview, after the user agreed." },
};

export const monitorCreateTool: Tool = {
  name: "monitor_create",
  title: "Create a monitor",
  annotations: { title: "Create a monitor", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  description:
    "Create a monitor that watches a topic (new results) or up to 10 pages (changes) on a schedule and records events that meet a condition. " +
    "Billed per run; the first run starts right away. Before calling, tell the user what will be created and the estimated cost " +
    "(monitor_preview shows it) and create only after they agree. Refused when a monitor with the same topic, pages or name exists, " +
    "unless the user wants another one (allow_duplicate). Webhooks cannot be set here: tell the user to add one with the Octen CLI " +
    "(octen monitor update <id> --webhook <url>).",
  inputSchema: {
    type: "object",
    properties: {
      type: { type: "string", enum: ["topic", "page"] },
      topic: { type: "object", properties: topicProps, required: ["query"] },
      page: { type: "object", properties: pageProps, required: ["urls"] },
      ...sharedSettingProps,
      allow_duplicate: { type: "boolean", description: "Create even though a monitor with the same topic, pages or name exists." },
    },
    required: ["type", "name"],
  },
};

export const monitorPreviewTool: Tool = {
  name: "monitor_preview",
  title: "Preview a monitor change",
  annotations: { title: "Preview a monitor change", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description:
    "Shows what a create, change or delete would do and cost, without doing it. Required before monitor_delete (it returns the confirm_token); " +
    "optional before monitor_create and monitor_update.",
  inputSchema: {
    type: "object",
    properties: {
      tool: { type: "string", enum: ["monitor_create", "monitor_update", "monitor_delete"] },
      arguments: { type: "object", description: "Exactly the arguments for that tool, without confirm_token." },
    },
    required: ["tool", "arguments"],
  },
};

// ---- matching --------------------------------------------------------------

export function normalizeTopic(q: string): string {
  return q.trim().replace(/\s+/g, " ").toLowerCase();
}

export function normalizeUrl(u: string): string {
  // Parsed, so "example.com?x" and "example.com/?x" compare equal; the query keeps its case.
  try {
    const url = new URL(/^https?:\/\//i.test(u.trim()) ? u.trim() : `https://${u.trim()}`);
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/$/, "") : "";
    return `${url.host}${path}${url.search}`;
  } catch { /* not a URL: fall back to the textual comparison below */ }
  const s = u.trim().replace(/^https?:\/\//i, "");
  const slash = s.indexOf("/");
  const host = (slash < 0 ? s : s.slice(0, slash)).toLowerCase();
  const rest = slash < 0 ? "" : s.slice(slash);
  return (host + rest).replace(/\/$/, "");
}

function matchesRequest(m: any, args: Record<string, any>): boolean {
  // Same name counts too: a create replayed after its monitor's topic was edited still carries the name.
  if (args.name && m.name === args.name) return true;
  if (args.type === "topic" && args.topic?.query) {
    const q = m.query ?? m.topic?.query;
    return typeof q === "string" && normalizeTopic(q) === normalizeTopic(args.topic.query);
  }
  if (args.type === "page" && Array.isArray(args.page?.urls)) {
    const wanted = new Set(args.page.urls.map(normalizeUrl));
    return (m.urls ?? m.page?.urls ?? []).some((u: string) => wanted.has(normalizeUrl(u)));
  }
  return false;
}

async function listAll(ctx: HandlerContext | undefined): Promise<{ ok: true; monitors: any[] } | { ok: false; text: string }> {
  const monitors: any[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < MAX_LIST_PAGES; i++) {
    const out = await monitorCall(ctx, { method: "GET", path: "/monitors", query: { limit: 100, cursor }, write: false, label: LABEL });
    if (!out.ok) return out;
    if (!Array.isArray(out.data?.monitors)) {
      return { ok: false, text: `${LABEL}: the monitor list reply carried no monitors; try again before deciding anything.` };
    }
    monitors.push(...out.data.monitors);
    cursor = out.data?.next_cursor || undefined;
    if (!cursor) return { ok: true, monitors };
  }
  return { ok: false, text: `${LABEL}: the monitor list did not end after ${MAX_LIST_PAGES} pages; try again later.` };
}


// ---- shared helpers ------------------------------------------------------------

/** A 2xx write reply without the expected result says nothing about whether it was applied. */
function incomplete(what: string, check: string): string {
  return `${LABEL}: the reply reported success but carried no ${what}; the request may already have taken effect. ${check}`;
}

export function keyOf(ctx: HandlerContext | undefined): string | undefined {
  return ctx ? ctx.apiKey : process.env.OCTEN_API_KEY;
}

export const DELETE_OFF =
  "monitor_delete is turned off on this server (OCTEN_MCP_CONFIRM_SECRET is not set). Use the Octen CLI or API to delete monitors.";

export function tokenFooter(token: string, expiresAt: string, tool: string): string {
  return `\nconfirm_token: ${token}\nexpires: ${expiresAt}\n` +
    `Show this preview to the user. Only after they agree, call ${tool} with the same arguments plus this confirm_token.`;
}

/** Checks a write call's token; returns the preview-time fingerprint or an error result. */
export function checkToken(tool: string, args: Record<string, any>, ctx: HandlerContext | undefined, secret: Buffer | null):
  { ok: true; fingerprint: string; issuedAt: number } | { ok: false; result: CallToolResult } {
  if (!secret) return { ok: false, result: err(DELETE_OFF) };
  const apiKey = keyOf(ctx);
  if (!apiKey) return { ok: false, result: err(missingKeyMessage(ctx)) };
  if (typeof args.confirm_token !== "string" || args.confirm_token === "") {
    return { ok: false, result: err(`${tool} needs a confirm_token. Call monitor_preview with tool "${tool}" and these arguments first, ` +
      "show the preview to the user, and call again with the token only after they agree.") };
  }
  const { confirm_token, ...rest } = args;
  const v = verifyToken({ secret, token: confirm_token, tool, args: rest, apiKey });
  if (v.ok) return v;
  const why = {
    malformed: "the confirm_token is not a valid token (copy it exactly)",
    signature: "the confirm_token was not issued by this server",
    expired: "the confirm_token has expired (10 minutes)",
    mismatch: "the confirm_token was issued for different arguments, another tool or another key",
  }[v.reason];
  return { ok: false, result: err(`Not done: ${why}. Call monitor_preview again with exactly these arguments.`) };
}

// ---- preview -------------------------------------------------------------------

type Previewer = (args: Record<string, any>, ctx: HandlerContext | undefined, secret: Buffer | null, apiKey: string) => Promise<CallToolResult>;

const PREVIEW_TARGETS: Record<string, { tool: Tool; preview: Previewer }> = {
  monitor_create: { tool: monitorCreateTool, preview: previewCreate },
};

/** Lets the update / delete module register its previewer without a cycle. */
export function registerPreview(name: string, tool: Tool, preview: Previewer): void {
  PREVIEW_TARGETS[name] = { tool, preview };
}

export async function handleMonitorPreview(args: Record<string, any>, ctx: HandlerContext | undefined, secret: Buffer | null): Promise<CallToolResult> {
  if (args.tool === "monitor_delete" && !secret) return err(DELETE_OFF);
  const target = PREVIEW_TARGETS[args.tool];
  if (!target) return err(`monitor_preview: unknown tool "${args.tool}".`);
  const inner: Record<string, any> = args.arguments ?? {};
  if ("confirm_token" in inner) return err("monitor_preview: leave confirm_token out of arguments.");
  const problem = validateArgs(target.tool.inputSchema, inner);
  if (problem) return err(`Invalid arguments for \`${args.tool}\`: ${problem}`);
  const apiKey = keyOf(ctx);
  if (!apiKey) return err(missingKeyMessage(ctx));
  return target.preview(inner, ctx, secret, apiKey);
}

function describeCreate(a: Record<string, any>): string[] {
  const lines = [`Type: ${a.type}`];
  if (a.type === "topic") lines.push(`Topic: ${a.topic?.query ?? "(missing)"}`);
  if (a.type === "page") lines.push(`Pages: ${(a.page?.urls ?? []).join(", ")}`);
  const t = a.topic ?? {};
  if (t.include_domains?.length) lines.push(`Only these domains: ${t.include_domains.join(", ")}`);
  if (t.exclude_domains?.length) lines.push(`Excluded domains: ${t.exclude_domains.join(", ")}`);
  for (const k of ["highlight", "full_content", "include_images"]) if (t[k] !== undefined) lines.push(`${k}: ${JSON.stringify(t[k])}`);
  const fields = a.topic?.output_schema ?? a.page?.output_schema ?? [];
  if (fields.length) {
    lines.push(`Fields: ${fields.map((f: any) => `${f.field_name} (${f.field_type}${f.field_desc ? `: ${f.field_desc}` : ""})`).join("; ")}`);
  }
  if (a.metadata) lines.push(`Metadata: ${JSON.stringify(a.metadata)}`);
  if (a.name) lines.push(`Name: ${a.name}`);
  lines.push(`Condition: ${a.condition ?? "(none: every new result or change is an event)"}`);
  const s = a.schedule;
  lines.push(`Schedule: ${s?.cron ? `cron ${s.cron}${s.timezone ? ` (${s.timezone})` : ""}` : `every ${s?.interval ?? "1h (default)"}`}`);
  lines.push(`Notifications: ${a.email?.to?.length ? `email to ${a.email.to.join(", ")}` : "none (read results with monitor_events)"}`);
  return lines;
}

async function previewCreate(args: Record<string, any>, ctx: HandlerContext | undefined): Promise<CallToolResult> {
  if ((args.type === "topic") !== Boolean(args.topic) || (args.type === "page") !== Boolean(args.page)) {
    return err('Invalid arguments for `monitor_create`: give `topic` for type "topic", or `page` for type "page".');
  }
  const badSchedule = scheduleProblem(args.schedule);
  if (badSchedule) return err(badSchedule);
  const listed = await listAll(ctx);
  if (!listed.ok) return err(listed.text);
  const matching = listed.monitors.filter((m) => matchesRequest(m, args));
  const lines = ["Preview only: nothing was created.", ...describeCreate(args)];
  lines.push(estimateCost({ type: args.type, urls: args.page?.urls?.length, schedule: args.schedule }), ...firstRunNotes(args));
  lines.push(`${listed.monitors.length} monitors in use (the documented limit is ${ACCOUNT_LIMIT} per account).`);
  lines.push(matching.length
    ? `Existing monitors with the same topic, pages or name (monitor_create refuses unless allow_duplicate; ask the user whether to reuse one): ${listMatches(matching)}`
    : "No existing monitor has the same topic, pages or name.");
  // Not enforced here: an account was observed above 30 (2026-12-02), so the API decides.
  if (listed.monitors.length >= ACCOUNT_LIMIT) {
    lines.push("The account is at or over the documented limit; the API may refuse this create with code 400101.");
  }
  return ok(lines.join("\n"));
}

const listMatches = (ms: any[]) => ms.map((m) => `${m.monitor_id} (${m.name ?? ""}, ${m.status})`).join("; ");

function firstRunNotes(a: Record<string, any>): string[] {
  const notes = ["The first run starts right away and is billed; it records a baseline."];
  if (a.email?.to?.length) notes.push("With email set, the first run may send email right away for results that meet the condition.");
  return notes;
}

// ---- create ----------------------------------------------------------------

export async function handleMonitorCreate(args: Record<string, any>, ctx?: HandlerContext): Promise<CallToolResult> {
  const { allow_duplicate, ...body } = args;
  if ((body.type === "topic") !== Boolean(body.topic) || (body.type === "page") !== Boolean(body.page)) {
    return err('Invalid arguments for `monitor_create`: give `topic` for type "topic", or `page` for type "page".');
  }
  const badSchedule = scheduleProblem(body.schedule);
  if (badSchedule) return err(badSchedule);
  // Same name counts as a match, so a retried create whose reply was lost cannot add a second monitor.
  if (allow_duplicate !== true) {
    const listed = await listAll(ctx);
    if (!listed.ok) return err(listed.text);
    const matching = listed.monitors.filter((m) => matchesRequest(m, body));
    if (matching.length) {
      return err(`Not created: existing monitors have the same topic, pages or name: ${listMatches(matching)}. ` +
        "Offer to reuse one; if the user wants another anyway, call again with allow_duplicate: true.");
    }
  }
  const out = await monitorCall(ctx, {
    method: "POST", path: "/monitors", body, write: true, label: LABEL,
    check: allow_duplicate === true
      ? "Check with monitor_list (name filter) before trying again; with allow_duplicate a repeat would add another monitor."
      : "Check with monitor_list (name filter) before trying again; a repeat create is refused while a same-name monitor exists.",
  });
  if (!out.ok) return err(out.text);
  if (!out.data?.monitor_id) return err(incomplete("monitor id", "Check with monitor_list (name filter) before trying again."));
  const first = out.data?.first_run_id ? `First run started: ${out.data.first_run_id} (read it with monitor_run).` : "The first run has started.";
  const cost = estimateCost({ type: body.type, urls: body.page?.urls?.length, schedule: body.schedule });
  return ok(["Created.", renderMonitor(out.data), first, cost, ...firstRunNotes(body).slice(1)].join("\n"));
}

// ---- update / delete / trigger ----------------------------------------------------

const CLEARABLE = ["condition", "webhook", "email", "metadata"] as const;

export const monitorUpdateTool: Tool = {
  name: "monitor_update",
  title: "Change a monitor",
  annotations: { title: "Change a monitor", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  description:
    "Change a monitor, or pause / resume it (status). Sends only the fields given; lists such as page.urls, output_schema, " +
    "domains, email.to and metadata replace the stored ones whole. `clear` removes condition, webhook, email or metadata. " +
    "Tell the user what will change before calling (monitor_preview shows it). Ask before resuming: it restarts billed runs.",
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", minLength: 1 },
      status: { type: "string", enum: ["active", "paused"] },
      topic: { type: "object", properties: topicProps },
      page: { type: "object", properties: pageProps },
      ...sharedSettingProps,
      clear: { type: "array", maxItems: 4, items: { type: "string", enum: [...CLEARABLE] } },
    },
    required: ["id"],
  },
};

export const monitorDeleteTool: Tool = {
  name: "monitor_delete",
  title: "Delete a monitor",
  annotations: { title: "Delete a monitor", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  description:
    "Delete a monitor the user named; it stops its runs and can't be undone. First call monitor_preview, show the preview, " +
    "end your reply and wait: the user asking to delete is not the confirmation, their reply to the preview is. " +
    "Then call with the confirm_token.",
  inputSchema: { type: "object", properties: { id: { type: "string", minLength: 1 }, ...confirmTokenProp }, required: ["id"] },
};

export const monitorTriggerTool: Tool = {
  name: "monitor_trigger",
  title: "Run a monitor now",
  annotations: { title: "Run a monitor now", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  description: "Run a monitor once now, outside its schedule. Each run is billed: don't trigger just to look again; read monitor_events instead.",
  inputSchema: { type: "object", properties: { id: { type: "string", minLength: 1 } }, required: ["id"] },
};

/** The settings a preview showed, as a digest; any change before the write refuses it. */
export function settingsFingerprint(m: any): string {
  return fingerprintOf({
    name: m.name, type: m.type, status: m.status, topic: m.topic, page: m.page, condition: m.condition,
    schedule: m.schedule, email: m.email, metadata: m.metadata, webhook: m.webhook?.url ?? null,
  });
}

async function getMonitor(ctx: HandlerContext | undefined, id: string) {
  const got = await monitorCall(ctx, { method: "GET", path: `/monitors/${encodeId(id)}`, write: false, label: LABEL });
  const m = got.ok ? got.data : undefined;
  // A record without its settings cannot be shown to the user, so no confirmation may rest on it.
  const complete = m && typeof m.status === "string" &&
    m.schedule && (typeof m.schedule.interval === "string" || typeof m.schedule.cron === "string") &&
    ((m.type === "topic" && typeof m.topic?.query === "string") || (m.type === "page" && Array.isArray(m.page?.urls) && m.page.urls.length > 0));
  if (got.ok && (m?.monitor_id !== id || !complete)) {
    return { ok: false as const, text: `${LABEL}: the reply did not fully describe monitor ${id}; nothing was changed. Try again.` };
  }
  return got;
}

/** A field set and cleared in one update would preview two changes and send one. */
function conflictingClear(a: Record<string, any>): string | null {
  const both = ((a.clear ?? []) as string[]).filter((f) => a[f] !== undefined);
  return both.length ? `Invalid arguments for \`monitor_update\`: ${both.join(", ")} is both set and in \`clear\`; do one or the other.` : null;
}


function patchBody(a: Record<string, any>): Record<string, unknown> {
  const { id: _i, clear, ...rest } = a;
  const body: Record<string, unknown> = { ...rest };
  for (const f of (clear ?? []) as string[]) body[f] = null;
  return body;
}

const REPLACED_WHOLE: [string, (a: any) => unknown][] = [
  ["page.urls", (a) => a.page?.urls], ["page.output_schema", (a) => a.page?.output_schema],
  ["topic.output_schema", (a) => a.topic?.output_schema], ["topic.include_domains", (a) => a.topic?.include_domains],
  ["topic.exclude_domains", (a) => a.topic?.exclude_domains], ["email.to", (a) => a.email?.to], ["metadata", (a) => a.metadata],
];

const q = (v: unknown) => (v === undefined || v === null ? "(none)" : JSON.stringify(v));

function updateLines(m: any, a: Record<string, any>): string[] {
  const lines: string[] = [];
  for (const k of ["status", "name", "condition", "schedule"]) if (k in a) lines.push(`${k}: ${q(m[k])} → ${q(a[k])}`);
  for (const k of ["topic", "page"]) {
    for (const [sub, v] of Object.entries(a[k] ?? {})) lines.push(`${k}.${sub}: ${q(m[k]?.[sub])} → ${q(v)}`);
  }
  if ("email" in a) lines.push(`email.to: ${q(m.email?.to)} → ${q(a.email?.to)}`);
  if ("metadata" in a) lines.push(`metadata: ${q(m.metadata)} → ${q(a.metadata)}`);
  for (const f of (a.clear ?? []) as string[]) lines.push(`${f}: ${q(f === "webhook" ? m.webhook?.url : m[f])} → removed`);
  for (const [path, get] of REPLACED_WHOLE) if (get(a) !== undefined) lines.push(`${path} is replaced as a whole; values not listed are dropped.`);
  return lines;
}

// Effects as listed in the Update Monitor reference, "Effect of each change".
function effectLines(m: any, a: Record<string, any>, after = false): string[] {
  const out: string[] = [];
  if (a.topic?.query !== undefined) {
    out.push("Changing the topic query clears the results found so far; the next run is judged like a first run, so results reported before may be reported again.");
  }
  if (a.page?.urls !== undefined) out.push("New URLs are judged like a first run; removed URLs are no longer compared.");
  const pageWithSchema = m.type === "page" && ((m.page?.output_schema ?? []).length > 0 || a.page?.output_schema);
  if (a.page?.output_schema !== undefined || (pageWithSchema && ("condition" in a || (a.clear ?? []).includes("condition")))) {
    out.push("The next run records a new baseline and is judged like a first run; a change during that run is not reported.");
  } else if ("condition" in a) {
    out.push("The new condition applies from the next run.");
  }
  if ((a.clear ?? []).includes("webhook")) out.push("Events will no longer be pushed to the webhook.");
  if (a.status === "active" && (after || m.status !== "active")) out.push("Resuming restarts scheduled, billed runs.");
  return out;
}

async function previewUpdate(a: Record<string, any>, ctx: HandlerContext | undefined): Promise<CallToolResult> {
  const conflict = conflictingClear(a) ?? scheduleProblem(a.schedule);
  if (conflict) return err(conflict);
  const got = await getMonitor(ctx, a.id);
  if (!got.ok) return err(got.text);
  const m = got.data;
  if ((a.topic && m.type !== "topic") || (a.page && m.type !== "page")) {
    return err(`Invalid arguments for \`monitor_update\`: monitor ${a.id} is a ${m.type} monitor.`);
  }
  const lines = ["Preview only: nothing was changed.", `Monitor ${m.monitor_id} (${m.type}, ${m.status}): ${m.name ?? ""}`, ...updateLines(m, a), ...effectLines(m, a)];
  if ("schedule" in a || a.page?.urls !== undefined || a.status === "active") {
    lines.push(estimateCost({
      type: m.type, urls: (a.page?.urls ?? m.page?.urls ?? []).length, schedule: a.schedule ?? m.schedule,
    }));
  }
  return ok(lines.join("\n"));
}

async function previewDelete(a: Record<string, any>, ctx: HandlerContext | undefined, secret: Buffer | null, apiKey: string): Promise<CallToolResult> {
  if (!secret) return err(DELETE_OFF);
  const got = await getMonitor(ctx, a.id);
  if (!got.ok) return err(got.text);
  const lines = ["Not deleted yet.", renderMonitor(got.data), "Deleting the monitor stops its runs. This can't be undone."];
  const { token, expiresAt } = issueToken({ secret, tool: "monitor_delete", args: a, apiKey, fingerprint: settingsFingerprint(got.data) });
  // Observed 2026-12-03: an agent took "delete it" as the confirmation and deleted in the same reply.
  return ok(lines.join("\n") + "\n" + tokenFooter(token, expiresAt, "monitor_delete") + "\n" +
    "End your reply now: show the user the above and wait for their answer. Their asking to delete is not the confirmation; " +
    "their reply to this preview is. Do not call monitor_delete in this reply.");
}

registerPreview("monitor_update", monitorUpdateTool, previewUpdate);
registerPreview("monitor_delete", monitorDeleteTool, previewDelete);

/** Re-reads the monitor and compares it with what the preview saw. */
async function recheck(ctx: HandlerContext | undefined, id: string, fingerprint: string, verb: string) {
  const got = await getMonitor(ctx, id);
  if (!got.ok) return { ok: false as const, gone: "code" in got && got.code === 404101, result: err(got.text) };
  if (settingsFingerprint(got.data) !== fingerprint) {
    return { ok: false as const, gone: false, result: err(`Not ${verb}: monitor ${id} changed since the preview. Call monitor_preview again.`) };
  }
  return { ok: true as const };
}

export async function handleMonitorUpdate(a: Record<string, any>, ctx?: HandlerContext): Promise<CallToolResult> {
  const conflict = conflictingClear(a) ?? scheduleProblem(a.schedule);
  if (conflict) return err(conflict);
  if (!Object.keys(patchBody(a)).length) return err("Invalid arguments for `monitor_update`: nothing to change; give at least one field, status or clear entry.");
  const check = `Check with monitor_get whether monitor ${a.id} already shows the change before trying again.`;
  const out = await monitorCall(ctx, { method: "PATCH", path: `/monitors/${encodeId(a.id)}`, body: patchBody(a), write: true, label: LABEL, check });
  if (!out.ok) return err(out.text);
  if (out.data?.monitor_id !== a.id) return err(incomplete("monitor", check));
  if (a.status && out.data.status !== a.status) {
    return err(`Outcome unknown: the reply shows status ${out.data.status}, not ${a.status}. ${check}`);
  }
  const verb = a.status === "paused" ? "Paused." : a.status === "active" ? "Resumed." : "Updated.";
  const notes = [
    ...REPLACED_WHOLE.filter(([, get]) => get(a) !== undefined).map(([path]) => `${path} was replaced as a whole; values not listed were dropped.`),
    ...effectLines(out.data, a, true),
  ];
  return ok([verb, renderMonitor(out.data), ...notes].join("\n"));
}

export async function handleMonitorDelete(a: Record<string, any>, ctx: HandlerContext | undefined, secret: Buffer | null): Promise<CallToolResult> {
  const checked = checkToken("monitor_delete", a, ctx, secret);
  if (!checked.ok) return checked.result;
  const re = await recheck(ctx, a.id, checked.fingerprint, "deleted");
  if (!re.ok) {
    return re.gone ? ok(`Monitor ${a.id} no longer exists (it may have been deleted already); nothing was sent.`) : re.result;
  }
  const out = await monitorCall(ctx, {
    method: "DELETE", path: `/monitors/${encodeId(a.id)}`, write: true, label: LABEL,
    check: `Check with monitor_get: code 404101 means monitor ${a.id} is gone.`,
  });
  if (!out.ok) return err(out.text);
  if (out.data?.status !== "deleted") {
    return err(`${LABEL}: the reply did not confirm the deletion. Check with monitor_get: code 404101 means monitor ${a.id} is gone.`);
  }
  return ok(`Deleted ${a.id}.`);
}

export async function handleMonitorTrigger(a: Record<string, any>, ctx?: HandlerContext): Promise<CallToolResult> {
  const out = await monitorCall(ctx, {
    method: "POST", path: `/monitors/${encodeId(a.id)}/trigger`, write: true, label: LABEL,
    check: "Before triggering again, look for a new manual run with monitor_runs.",
  });
  if (!out.ok) return err(out.text);
  if (!out.data?.run_id) return err(incomplete("run id", "Before triggering again, look for a new manual run with monitor_runs."));
  return ok(`Run started: ${out.data.run_id} (${out.data?.status ?? "queued"}). Read it with monitor_run when it finishes.`);
}
