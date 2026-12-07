/**
 * The five read-only Monitor tools. Limits match the API reference (2026-12-02).
 */
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";

import type { HandlerContext } from "./http.js";
import { encodeId, monitorCall, type MonitorRequest } from "./monitorApi.js";
import { renderEvents, renderMonitor, renderMonitorList, renderRun, renderRuns } from "./monitorRender.js";

const LABEL = "Octen Monitor";

export const READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const id = { type: "string", minLength: 1, description: "Monitor id from monitor_list or monitor_create." };
const cursor = { type: "string", description: "next_cursor from the previous page." };
const orderBy = { type: "string", enum: ["time_desc", "time_asc"], description: "Newest or oldest first (default time_desc)." };

function tool(name: string, title: string, description: string, properties: Record<string, object>, required: string[] = []): Tool {
  return {
    name,
    title,
    annotations: { title, ...READ_ANNOTATIONS },
    description,
    inputSchema: { type: "object", properties, ...(required.length ? { required } : {}) },
  };
}

export const monitorListTool = tool("monitor_list", "List monitors",
  "List the account's monitors (topic or pages watched on a schedule): id, type, status, name and what each watches. Check this before creating one to avoid duplicates.",
  {
    status: { type: "string", enum: ["active", "paused"] },
    name: { type: "string", description: "Part of a monitor name." },
    limit: { type: "integer", minimum: 1, maximum: 100 },
    cursor,
    page_no: { type: "integer", minimum: 1, maximum: 10000, description: "Page number, instead of cursor." },
  });

export const monitorGetTool = tool("monitor_get", "Get a monitor",
  "Show one monitor's full settings, status, next and last run.", { id }, ["id"]);

export const monitorRunsTool = tool("monitor_runs", "List a monitor's runs",
  "List a monitor's runs (each check), with counts, cost, and why a run was skipped or failed.",
  {
    id,
    status: { type: "string", enum: ["queued", "processing", "completed", "skipped", "failed"] },
    order_by: orderBy,
    only_changed: { type: "boolean", description: "Only runs that detected changes or new results (items_changed > 0)." },
    only_notified: { type: "boolean", description: "Only runs that met the notify condition and produced events (items_notified > 0). With only_changed, runs matching both." },
    limit: { type: "integer", minimum: 1, maximum: 100 },
    cursor,
  }, ["id"]);

export const monitorRunTool = tool("monitor_run", "Get one run",
  "Show one run with every item it checked. Full content is cut to max_chars per item (default 2000).",
  { id, run_id: { type: "string", minLength: 1 }, max_chars: { type: "integer", minimum: 200, maximum: 100000 } }, ["id", "run_id"]);

export const monitorEventsTool = tool("monitor_events", "List a monitor's events",
  "List what a monitor found: new results or page changes that met its condition. Use this to answer \"what changed?\".",
  {
    id,
    run_id: { type: "string", description: "Only events from this run." },
    order_by: orderBy,
    limit: { type: "integer", minimum: 1, maximum: 20 },
    cursor,
  }, ["id"]);

const err = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });
const ok = (text: string): CallToolResult => ({ content: [{ type: "text", text }] });

async function read(ctx: HandlerContext | undefined, req: Omit<MonitorRequest, "method" | "write" | "label">, render: (d: any) => string) {
  const out = await monitorCall(ctx, { ...req, method: "GET", write: false, label: LABEL });
  return out.ok ? ok(render(out.data)) : err(out.text);
}

export function handleMonitorList(args: Record<string, any>, ctx?: HandlerContext): Promise<CallToolResult> {
  const { status, name, limit, cursor: c, page_no } = args;
  return read(ctx, { path: "/monitors", query: { status, name, limit, cursor: c, page_no } }, renderMonitorList);
}

export function handleMonitorGet(args: Record<string, any>, ctx?: HandlerContext): Promise<CallToolResult> {
  return read(ctx, { path: `/monitors/${encodeId(args.id)}` }, renderMonitor);
}

export function handleMonitorRuns(args: Record<string, any>, ctx?: HandlerContext): Promise<CallToolResult> {
  const { status, order_by, only_changed, only_notified, limit, cursor: c } = args;
  return read(ctx, { path: `/monitors/${encodeId(args.id)}/runs`, query: { status, order_by, only_changed, only_notified, limit, cursor: c } }, renderRuns);
}

export function handleMonitorRun(args: Record<string, any>, ctx?: HandlerContext): Promise<CallToolResult> {
  return read(ctx, { path: `/monitors/${encodeId(args.id)}/runs/${encodeId(args.run_id)}` }, (d) => renderRun(d, args.max_chars));
}

export function handleMonitorEvents(args: Record<string, any>, ctx?: HandlerContext): Promise<CallToolResult> {
  const { run_id, order_by, limit, cursor: c } = args;
  return read(ctx, { path: `/monitors/${encodeId(args.id)}/events`, query: { run_id, order_by, limit, cursor: c } }, renderEvents);
}
