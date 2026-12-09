/** `search_agent` / `search_agent_result` for Octen Search Agent: https://docs.octen.ai/api-reference/post-search-agent
 * Submit returns the task_id at once: a billed call held open can be cut by a proxy and lose the id.
 * Reading waits a bounded window (under the 60s client default); a cut read is free to retry. */
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  requestJson, OctenHttpError, bodyReadFailure, nonEnvelopeFailure, isOctenEnvelope, missingKeyMessage,
  type HandlerContext,
} from "./http.js";
import { jsonResult } from "./output.js";
import { encodeId } from "./monitorApi.js";
import { errorResult } from "./search.js";

const LABEL = "Octen Search Agent";

const DEFAULT_TIMING = { windowMs: 45_000, intervalMs: 3_000 };
let timing = { ...DEFAULT_TIMING };

/** Tests shrink the window; no argument restores the defaults. Returns the timing now in force. */
export function _setAgentTimingForTests(t?: { windowMs: number; intervalMs: number }): { windowMs: number; intervalMs: number } {
  timing = t ? { ...t } : { ...DEFAULT_TIMING };
  return { ...timing };
}

const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);
const PENDING = new Set(["queued", "running"]);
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
    "Tier auto (the default) sets the depth for the question and is billed by actual usage. The fixed tiers are " +
    "billed per task: low $0.05, medium $0.2, high $0.5 (deepest). Pick a fixed tier when the cost must be " +
    "predictable.\n\n" +
    "Returns a task_id right away; get the answer with search_agent_result, which waits up to 45 seconds per " +
    "call. Never call search_agent again for the same question: that bills a new task.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 1, description: "The question. For a follow-up, only the new question." },
      tier: {
        type: "string", enum: ["auto", "low", "medium", "high"], default: "auto",
        description: "Default auto, billed by actual usage. Search depth, cost and time rise from low to high.",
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
  const query = typeof rawArgs.query === "string" ? rawArgs.query : "";
  if (!query.trim()) return errorResult("`query` must be a non-empty question.");
  const apiKey = ctx ? ctx.apiKey : process.env.OCTEN_API_KEY;
  if (!apiKey) return errorResult(missingKeyMessage(ctx));

  const tier = typeof rawArgs.tier === "string" ? rawArgs.tier : "auto";
  const body: Record<string, unknown> = { messages: [{ role: "user", content: query }], tier };
  if (rawArgs.response_format !== undefined) body.response_format = rawArgs.response_format;
  if (rawArgs.previous_task_id !== undefined) body.previous_task_id = rawArgs.previous_task_id;

  let resp: Response;
  try {
    resp = await requestJson({
      apiKey, forward: ctx?.forward, signal: ctx?.signal,
      method: "POST", path: "/v1/agent", body, label: LABEL,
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
  if (resp.status >= 200 && resp.status < 300 && typeof data?.task_id === "string" && validTaskId(data.task_id)) {
    if (ctx?.output === "json") return jsonResult(data);
    const t = data.tier ?? tier;
    return { content: [{ type: "text", text: [
      `Submitted · tier ${t} · task_id ${data.task_id}`,
      "Call search_agent_result with this task_id to get the answer. Each call waits up to 45 seconds.",
      DO_NOT_RESUBMIT,
    ].join("\n") }] };
  }
  if (isOctenEnvelope(data) && typeof data.code === "number" && resp.status >= 400) {
    // Only the API's own error (non-zero code and a msg) proves no task was created; a hop may answer after forwarding.
    const octen = data.code !== 0 && typeof data.msg === "string";
    const msg = String(data.msg ?? data.message ?? "(no msg)");
    const text = `${LABEL}: code=${data.code} msg=${msg} request_id=${data.request_id}`;
    if (!octen) return errorResult(`${text}. ${MAYBE_CREATED}`);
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
  return waitForTask(taskId, { ...ctx, apiKey }, apiKey, performance.now());
}

/** `.` and `..` survive encoding and would resolve to another route; `/` would reach a sub-path. */
function validTaskId(id: string): boolean {
  if (id.trim() === "" || id === "." || id === ".." || id.includes("/")) return false;
  try { encodeURIComponent(id); return true; } catch { return false; } // a lone surrogate throws
}

type Fetched =
  | { kind: "task"; task: any }
  | { kind: "transient"; text: string }
  | { kind: "fatal"; text: string; status: number; enveloped: boolean };

async function fetchTask(taskId: string, ctx: HandlerContext, apiKey: string, remainingMs: number): Promise<Fetched> {
  let resp: Response;
  try {
    resp = await requestJson({
      apiKey, forward: ctx.forward, signal: ctx.signal,
      method: "GET", path: `/v1/agent/${encodeId(taskId)}`, label: LABEL,
      timeoutSec: Math.floor(remainingMs / 100) / 10, defaultTimeoutSec: 45, canRaiseTimeout: false,
      retry: "read",
    });
  } catch (e) {
    if (!(e instanceof OctenHttpError)) throw e;
    return { kind: "transient", text: e.message };
  }
  // A 4xx other than 408/429 will not change on the next poll, enveloped or not.
  const settled = (text: string, enveloped = false): Fetched =>
    resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429
      ? { kind: "fatal", text, status: resp.status, enveloped }
      : { kind: "transient", text };
  let data: any;
  try {
    data = await resp.json();
  } catch (e) {
    return settled(bodyReadFailure(LABEL, resp, e));
  }
  if (resp.status >= 200 && resp.status < 300 && typeof data?.task_id === "string") return { kind: "task", task: data };
  if (isOctenEnvelope(data) && typeof data.code === "number") {
    // Only the API's own error carries a msg; a hop's 404 says nothing about the task.
    const octen = data.code !== 0 && typeof data.msg === "string";
    return settled(`${LABEL}: code=${data.code} msg=${data.msg ?? data.message ?? "(no msg)"} request_id=${data.request_id}`, octen);
  }
  return settled(nonEnvelopeFailure(LABEL, resp, data) ?? `${LABEL}: HTTP ${resp.status}`);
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

/** Poll the task until it ends or the window closes. */
async function waitForTask(taskId: string, c: HandlerContext, apiKey: string, startedAt: number): Promise<CallToolResult> {
  const closesAt = startedAt + timing.windowMs;
  let status: string | undefined;
  let tier: string | undefined;
  let lastError: string | undefined;
  let lastTask: unknown;
  let progress = c.sendProgress;

  while (!c.signal?.aborted) {
    // Each GET gets the time left, rounded down, so the last one cannot overrun the window.
    const remaining = closesAt - performance.now();
    if (remaining < 100) break;
    const got = await fetchTask(taskId, c, apiKey, remaining);
    if (c.signal?.aborted) break;
    if (got.kind === "task") {
      // Under json only this task, finished or still pending, is returned; failed and cancelled keep their text errors below.
      if (c.output === "json" && (got.task.task_id !== taskId || !(TERMINAL.has(got.task.status) || PENDING.has(got.task.status)))) {
        return errorResult(`${LABEL}: unexpected task ${JSON.stringify({ task_id: got.task.task_id, status: got.task.status })} · task_id ${taskId}`);
      }
      if (c.output === "json" && got.task.status === "succeeded") return jsonResult(got.task);
      if (TERMINAL.has(got.task.status)) return renderTask(got.task);
      if (!PENDING.has(got.task.status)) {
        return { content: [{ type: "text", text: [
          `${LABEL}: Unexpected status ${JSON.stringify(got.task.status)} · task_id ${taskId}`,
          "Call search_agent_result again later with this task_id.",
          DO_NOT_RESUBMIT,
        ].join("\n") }] };
      }
      status = got.task.status;
      tier = got.task.tier ?? tier;
      lastTask = got.task;
      lastError = undefined;
    } else if (got.kind === "fatal") {
      // Only Octen's own 404 means the task is gone; anything else may be a misrouted proxy.
      if (got.enveloped && got.status === 404) {
        return errorResult(`${got.text} The task_id does not exist or has expired. · task_id ${taskId}`);
      }
      return errorResult(`${got.text} · task_id ${taskId}\n${DO_NOT_RESUBMIT}`);
    } else {
      lastError = got.text;
    }
    if (progress) {
      // Not awaited: a stalled transport must not hold the poll past its window or abort.
      const secs = Math.round((performance.now() - startedAt) / 1000);
      const send = progress;
      Promise.resolve().then(() => send(secs, `${status ?? "waiting"}, ${secs}s`)).catch(() => {
        progress = undefined; // the connection is gone; keep polling, stop reporting
      });
    }
    if (performance.now() + timing.intervalMs >= closesAt) break;
    await sleep(timing.intervalMs, c.signal);
  }
  if (c.output === "json") {
    // Only a pending task from the last poll is current; otherwise prose would break a JSON client, so it is an error.
    if (lastTask !== undefined && lastError === undefined) return jsonResult(lastTask);
    return { ...stillRunning(taskId, startedAt, status, tier, lastError), isError: true };
  }
  return stillRunning(taskId, startedAt, status, tier, lastError);
}

function stillRunning(
  taskId: string, startedAt: number, status: string | undefined, tier: string | undefined, lastError: string | undefined,
): CallToolResult {
  const secs = Math.round((performance.now() - startedAt) / 1000);
  const lines = [
    status
      ? `Still running (status ${status}) after ${secs}s${tier ? ` · tier ${tier}` : ""} · task_id ${taskId}`
      : `No result yet after ${secs}s · task_id ${taskId}`,
    ...(lastError ? [`Last check failed: ${lastError}`] : []),
    "Call search_agent_result with this task_id to get the answer.",
    DO_NOT_RESUBMIT,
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
  const status = `Status: succeeded${task.tier ? ` · tier ${task.tier}${billed}` : ""} · task_id ${id}`;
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
  const body = content.trim() ? content : "The task succeeded but returned no answer text.";
  return { content: [{ type: "text", text: [status, "", body, "", ...sources, ...notes].join("\n") }] };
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
