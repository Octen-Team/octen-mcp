/**
 * `search_agent` and `search_agent_result` — wrap Octen Search Agent
 * (https://docs.octen.ai/api-reference/post-search-agent): POST /v1/agent
 * submits a task, GET /v1/agent/{task_id} reads it.
 *
 * A call waits a bounded window (under the 60s default request timeout of
 * MCP clients) and polls; past it the task_id comes back instead. Once a task
 * exists, every exit carries its id: a model that sees an error without one
 * resubmits, and each submission is billed.
 */
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  requestJson, OctenHttpError, bodyReadFailure, nonEnvelopeFailure, isOctenEnvelope, missingKeyMessage,
  type HandlerContext,
} from "./http.js";
import { encodeId } from "./monitorApi.js";
import { errorResult } from "./search.js";

const LABEL = "Octen Search Agent";

const DEFAULT_TIMING = { windowMs: 45_000, firstPollMs: 2_000, intervalMs: 3_000 };
let timing = { ...DEFAULT_TIMING };

/** Tests shrink the window; no argument restores the defaults. */
export function _setAgentTimingForTests(t?: { windowMs: number; firstPollMs: number; intervalMs: number }): void {
  timing = t ? { ...t } : { ...DEFAULT_TIMING };
}

const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);
const DO_NOT_RESUBMIT = "Do not call search_agent again for the same question: that starts and bills a new task.";

const READ_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, openWorldHint: true } as const;

const MAYBE_CREATED =
  "The task may have been created and billed, but no task_id came back. Do not retry automatically; " +
  "if you retry, tell the user first that this may bill a second task.";
const INFLIGHT_MARK = "Too many agent tasks in progress";

export const searchAgentTool: Tool = {
  name: "search_agent",
  title: "Search Agent",
  annotations: { title: "Search Agent", ...READ_ANNOTATIONS, idempotentHint: false },
  description:
    "Ask a question that needs several searches and page reads; an agent plans the searches, reads the pages and " +
    "returns a cited answer (Markdown, or JSON in your schema). For a single lookup, `search` is faster and cheaper.\n\n" +
    "Billed per task by tier: low $0.05 (about 20s), medium $0.2 (about 1–2 min), high $0.5 (several minutes, " +
    "deepest). auto is billed by actual usage and can cost more than high; it needs a balance of at least $5 " +
    "(other tiers $1). Start with low and raise the tier only for hard questions.\n\n" +
    "Waits up to 45 seconds. If the task is not done by then you get its task_id: fetch the answer with " +
    "search_agent_result, and never call search_agent again for the same question, which bills a new task.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1, description: "The question. For a follow-up, only the new question." },
      tier: {
        type: "string", enum: ["auto", "low", "medium", "high"], default: "low",
        description: "Search depth, cost and time rise from low to high. Default low.",
      },
      response_format: {
        type: "object",
        description: "Optional. {type: \"json_schema\", schema: {...}} returns JSON matching the schema; the schema " +
          "must be an object whose top-level type is \"object\". Default is a Markdown answer.",
        properties: {
          type: { type: "string", enum: ["text", "json_schema"] },
          schema: { type: "object" },
        },
      },
      previous_task_id: {
        type: "string",
        description: "To ask a follow-up, the task_id of an earlier task that succeeded. A task still running " +
          "cannot be followed up: get its answer with search_agent_result first.",
      },
    },
    required: ["query"],
  },
};

export async function handleSearchAgent(rawArgs: Record<string, unknown>, ctx?: HandlerContext): Promise<CallToolResult> {
  const startedAt = Date.now();
  const query = typeof rawArgs.query === "string" ? rawArgs.query : "";
  if (!query.trim()) return errorResult("`query` must be a non-empty question.");
  const apiKey = ctx ? ctx.apiKey : process.env.OCTEN_API_KEY;
  if (!apiKey) return errorResult(missingKeyMessage(ctx));

  const tier = typeof rawArgs.tier === "string" ? rawArgs.tier : "low";
  const body: Record<string, unknown> = { messages: [{ role: "user", content: query }], tier };
  if (rawArgs.response_format !== undefined) body.response_format = rawArgs.response_format;
  if (rawArgs.previous_task_id !== undefined) body.previous_task_id = rawArgs.previous_task_id;

  let resp: Response;
  try {
    resp = await requestJson({
      apiKey, forward: ctx?.forward, signal: ctx?.signal,
      method: "POST", path: "/v1/agent", body, label: LABEL,
      timeoutSec: Math.max(1, Math.ceil((startedAt + timing.windowMs - Date.now()) / 1000)),
      defaultTimeoutSec: 45, canRaiseTimeout: false, retry: "write",
    });
  } catch (e) {
    if (!(e instanceof OctenHttpError)) throw e;
    return errorResult(e.uncertain ? `${e.message}. ${MAYBE_CREATED}` : e.message);
  }
  let data: any;
  try {
    data = await resp.json();
  } catch (e) {
    // A torn body after the POST says nothing about whether the task exists.
    return errorResult(`${bodyReadFailure(LABEL, resp, e)}. ${MAYBE_CREATED}`);
  }
  if (resp.status >= 200 && resp.status < 300 && typeof data?.task_id === "string") {
    return waitForTask(data.task_id, { ...ctx, apiKey }, startedAt, { submitted: true, tier: data.tier ?? tier });
  }
  if (isOctenEnvelope(data) && typeof data.code === "number" && resp.status >= 400) {
    // An Octen error answer means the task was not created (the API marks a failed create as rejected).
    const msg = String(data.msg ?? "(no msg)");
    const text = `${LABEL}: code=${data.code} msg=${msg} request_id=${data.request_id}`;
    if (resp.status === 429 && msg.includes(INFLIGHT_MARK)) {
      return errorResult(`${text}\nFetch the tasks already submitted with search_agent_result before starting another.`);
    }
    return errorResult(resp.status >= 500 ? `${text}\nNo task was created; it is safe to retry.` : text);
  }
  // A redirect, a proxy's 5xx, or a 2xx without a task: the task may exist.
  return errorResult(`${nonEnvelopeFailure(LABEL, resp, data) ?? `${LABEL}: HTTP ${resp.status}`}. ${MAYBE_CREATED}`);
}

export const searchAgentResultTool: Tool = {
  name: "search_agent_result",
  title: "Search Agent result",
  annotations: { title: "Search Agent result", ...READ_ANNOTATIONS, idempotentHint: true },
  description:
    "Get the answer of a Search Agent task by the task_id that search_agent returned. Waits up to 45 seconds; " +
    "if the task is still running, call again later with the same task_id. Free: reading a task is not billed. " +
    "Tasks expire after a while, after which the task_id is no longer found.",
  inputSchema: {
    type: "object",
    properties: {
      task_id: { type: "string", minLength: 1, description: "The task_id returned by search_agent." },
    },
    required: ["task_id"],
  },
};

export async function handleSearchAgentResult(rawArgs: Record<string, unknown>, ctx?: HandlerContext): Promise<CallToolResult> {
  const taskId = rawArgs.task_id;
  if (typeof taskId !== "string" || !validTaskId(taskId)) {
    return errorResult("Invalid task_id: use the task_id returned by search_agent.");
  }
  const apiKey = ctx ? ctx.apiKey : process.env.OCTEN_API_KEY;
  if (!apiKey) return errorResult(missingKeyMessage(ctx));
  return waitForTask(taskId, { ...ctx, apiKey }, Date.now(), { submitted: false });
}

/** `.` and `..` survive encoding and would resolve to another route; `/` would reach a sub-path. */
function validTaskId(id: string): boolean {
  return id.trim() !== "" && id !== "." && id !== ".." && !id.includes("/");
}

type Fetched =
  | { kind: "task"; task: any }
  | { kind: "transient"; text: string }
  | { kind: "fatal"; text: string; status: number };

async function fetchTask(taskId: string, ctx: HandlerContext, remainingMs: number): Promise<Fetched> {
  let resp: Response;
  try {
    resp = await requestJson({
      apiKey: ctx.apiKey!, forward: ctx.forward, signal: ctx.signal,
      method: "GET", path: `/v1/agent/${encodeId(taskId)}`, label: LABEL,
      timeoutSec: Math.max(1, Math.ceil(remainingMs / 1000)), defaultTimeoutSec: 45, canRaiseTimeout: false,
      retry: "read",
    });
  } catch (e) {
    if (!(e instanceof OctenHttpError)) throw e;
    return { kind: "transient", text: e.message };
  }
  let data: any;
  try {
    data = await resp.json();
  } catch (e) {
    return { kind: "transient", text: bodyReadFailure(LABEL, resp, e) };
  }
  if (resp.status >= 200 && resp.status < 300 && typeof data?.task_id === "string") return { kind: "task", task: data };
  if (isOctenEnvelope(data) && typeof data.code === "number") {
    const text = `${LABEL}: code=${data.code} msg=${data.msg ?? "(no msg)"} request_id=${data.request_id}`;
    // 429 and 5xx pass; 401, 404 and other 4xx will not change on the next poll.
    if (resp.status === 429 || resp.status >= 500) return { kind: "transient", text };
    return { kind: "fatal", text, status: resp.status };
  }
  return { kind: "transient", text: nonEnvelopeFailure(LABEL, resp, data) ?? `${LABEL}: HTTP ${resp.status}` };
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/**
 * Poll the task until it ends or the window closes. `submitted` marks a call
 * that created the task, so its exits also warn against resubmitting.
 */
export async function waitForTask(
  taskId: string, ctx: HandlerContext | undefined, startedAt: number, opts: { submitted: boolean; tier?: string },
): Promise<CallToolResult> {
  const c: HandlerContext = { ...ctx, apiKey: ctx?.apiKey ?? process.env.OCTEN_API_KEY };
  const closesAt = startedAt + timing.windowMs;
  let status: string | undefined;
  let tier = opts.tier;
  let lastError: string | undefined;
  let progress = c.sendProgress;

  if (opts.submitted) await sleep(timing.firstPollMs, c.signal);
  while (!c.signal?.aborted) {
    const remaining = closesAt - Date.now();
    if (remaining <= 0) break;
    const got = await fetchTask(taskId, c, remaining);
    if (c.signal?.aborted) break;
    if (got.kind === "task") {
      if (TERMINAL.has(got.task.status)) return renderTask(got.task);
      status = got.task.status;
      tier = got.task.tier ?? tier;
      lastError = undefined;
    } else if (got.kind === "fatal") {
      const hint = got.status === 404 ? " The task_id does not exist or has expired." : "";
      return errorResult(`${got.text}${hint} · task_id ${taskId}` + (opts.submitted ? `\n${DO_NOT_RESUBMIT}` : ""));
    } else {
      lastError = got.text;
    }
    if (progress) {
      const secs = Math.round((Date.now() - startedAt) / 1000);
      try {
        await progress(secs, `${status ?? "waiting"}, ${secs}s`);
      } catch {
        progress = undefined; // the connection is gone; keep polling, stop reporting
      }
    }
    if (Date.now() + timing.intervalMs >= closesAt) break;
    await sleep(timing.intervalMs, c.signal);
  }
  return stillRunning(taskId, startedAt, status, tier, lastError, opts.submitted);
}

function stillRunning(
  taskId: string, startedAt: number, status: string | undefined, tier: string | undefined,
  lastError: string | undefined, submitted: boolean,
): CallToolResult {
  const secs = Math.round((Date.now() - startedAt) / 1000);
  const hint = tier === "low" || tier === "medium"
    ? "it usually needs about 1–2 more minutes"
    : "it may take several more minutes";
  const lines = [
    status
      ? `Still running (status ${status}) after ${secs}s${tier ? ` · tier ${tier}` : ""} · task_id ${taskId}`
      : `No result yet after ${secs}s · task_id ${taskId}`,
    ...(lastError ? [`Last check failed: ${lastError}`] : []),
    `Call search_agent_result with this task_id to get the answer (${hint}).`,
    ...(submitted ? [DO_NOT_RESUBMIT] : []),
  ];
  return { content: [{ type: "text", text: lines.join("\n") }] };
}

function renderTask(task: any): CallToolResult {
  const id = task.task_id;
  const cost = typeof task.meta?.cost === "number" ? task.meta.cost : undefined;
  if (task.status === "failed") {
    const err = task.error ?? {};
    return errorResult(`Failed (${err.code ?? "AGENT_FAILED"}): ${err.message ?? "the task failed."} · task_id ${id} · Failed tasks are not billed.`);
  }
  if (task.status === "cancelled") {
    return errorResult(`Cancelled · task_id ${id}` + (cost !== undefined ? ` · billed $${cost}` : ""));
  }

  const message = task.choices?.[0]?.message ?? {};
  const content: string = typeof message.content === "string" ? message.content : "";
  const billed = task.meta?.billed_tier
    ? ` (billed ${task.meta.billed_tier}${cost !== undefined ? `, $${cost}` : ""})`
    : "";
  const status = `Status: succeeded · tier ${task.tier}${billed} · task_id ${id}`;
  const sources = renderSources(message.annotations);
  const notes = [
    ...(task.stop_reason === "budget_reached" || task.stop_reason === "time_limit_reached"
      ? ["Note: the agent wrapped up early after reaching its budget or time limit, so the answer may be incomplete."]
      : []),
    "To ask a follow-up, pass this task_id as previous_task_id to search_agent.",
  ];

  if (isJsonObject(content)) {
    // JSON goes alone in the first block, so a client that reads one block can parse it.
    return { content: [
      { type: "text", text: content },
      { type: "text", text: [status, ...sources, ...notes].join("\n") },
    ] };
  }
  return { content: [{ type: "text", text: [status, "", content, "", ...sources, ...notes].join("\n") }] };
}

/** Numbered by first appearance, one per URL: the same rule the API uses for [^n] markers. */
function renderSources(annotations: unknown): string[] {
  if (!Array.isArray(annotations)) return [];
  const seen = new Map<string, string>();
  for (const a of annotations) {
    const u = a?.url_citation;
    if (typeof u?.url === "string" && !seen.has(u.url)) seen.set(u.url, typeof u.title === "string" ? u.title : u.url);
  }
  if (!seen.size) return [];
  return ["Sources:", ...[...seen].map(([url, title], i) => `[${i + 1}] ${title} — ${url}`), ""];
}

function isJsonObject(s: string): boolean {
  const t = s.trim();
  if (!t.startsWith("{")) return false;
  try {
    const v = JSON.parse(t);
    return typeof v === "object" && v !== null && !Array.isArray(v);
  } catch {
    return false;
  }
}
