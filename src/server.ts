/**
 * Transport-agnostic assembly of the Octen MCP server.
 *
 * Everything about the server that is NOT "how bytes arrive" lives here — the
 * tool roster, dispatch, per-call observability, Beta gating — so the stdio
 * entry (`index.ts`) and the HTTP entry (`httpServer.ts`) cannot drift apart.
 * The two entries differ in exactly one meaningful way, expressed as
 * {@link CreateServerOptions.getApiKey}: stdio serves one user whose key lives
 * in the environment; HTTP serves many keys, one per request.
 */
import type { OutputFormat } from "./output.js";
import { createRequire } from "node:module";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { extractTool, handleExtract } from "./extract.js";
import {
  searchTool,
  handleSearch,
  broadSearchTool,
  handleBroadSearch,
} from "./search.js";
import { newsSearchTool, handleNewsSearch } from "./newsSearch.js";
import { businessSearchTool, handleBusinessSearch } from "./businessSearch.js";
import { placeSearchTool, handlePlaceSearch } from "./placeSearch.js";
import { pulseSearchTool, handlePulseSearch } from "./pulseSearch.js";
import { premierSearchTool, handlePremierSearch } from "./premierSearch.js";
import { imageSearchTool, handleImageSearch } from "./imageSearch.js";
import { designSearchTool, handleDesignSearch } from "./designSearch.js";
import { videoSearchTool, handleVideoSearch } from "./videoSearch.js";
import { logEvent, type HandlerContext } from "./http.js";
import { confirmSecret } from "./confirm.js";
import {
  monitorListTool, monitorGetTool, monitorRunsTool, monitorRunTool, monitorEventsTool,
  handleMonitorList, handleMonitorGet, handleMonitorRuns, handleMonitorRun, handleMonitorEvents,
} from "./monitorTools.js";
import {
  monitorPreviewTool, monitorCreateTool, monitorUpdateTool, monitorDeleteTool, monitorTriggerTool,
  handleMonitorPreview, handleMonitorCreate, handleMonitorUpdate, handleMonitorDelete, handleMonitorTrigger,
} from "./monitorWrite.js";
import { validateArgs } from "./validate.js";
import {
  searchAgentTool, searchAgentResultTool, handleSearchAgent, handleSearchAgentResult,
} from "./searchAgent.js";

// Read the version from package.json rather than restating it here — the
// hardcoded copy silently drifted (0.3.6 while the package shipped as 0.3.7),
// which made the version a client reported useless for triaging bug reports.
const require = createRequire(import.meta.url);
export const { version: VERSION } = require("../package.json") as { version: string };

// Beta tools are invite-only. A host can hide them from tool discovery so
// agents never surface capabilities most accounts can't use. `image_search`
// was one until the API opened it to every account; it is now listed like any
// other tool. This is a process-level switch: under stdio that means per-install;
// under HTTP it gates the whole deployment. The tool list is deliberately NOT
// per-key: `initialize` and `tools/list` are
// unauthenticated, so the list must be computable without a credential — a key
// without Beta access gets a clear 403 envelope error at call time instead.
const betaFlag = (process.env.OCTEN_ENABLE_BETA_TOOLS ?? "").trim().toLowerCase();
const BETA_TOOLS_ENABLED = !["false", "0", "off", "no"].includes(betaFlag);
const BETA_TOOL_NAMES = new Set(["video_search"]);

const searchTools = [
  searchTool,
  newsSearchTool,
  businessSearchTool,
  placeSearchTool,
  pulseSearchTool,
  broadSearchTool,
  premierSearchTool,
  extractTool,
  imageSearchTool,
  designSearchTool,
  videoSearchTool,
];
const monitorTools = [
  monitorListTool, monitorGetTool, monitorRunsTool, monitorRunTool, monitorEventsTool,
  monitorPreviewTool, monitorCreateTool, monitorUpdateTool, monitorDeleteTool, monitorTriggerTool,
];
const agentTools = [searchAgentTool, searchAgentResultTool];
const allTools = [...searchTools, ...monitorTools, ...agentTools];

export type ToolGroup = "search" | "monitor" | "agent";
export const TOOL_GROUPS: Record<ToolGroup, readonly string[]> = {
  search: searchTools.map((t) => t.name),
  monitor: monitorTools.map((t) => t.name),
  agent: agentTools.map((t) => t.name),
};

/** Removed in read-only mode: every tool that is not read-only, and the preview that only serves them. */
export const WRITE_TOOL_NAMES: readonly string[] = [
  ...allTools.filter((t) => t.annotations?.readOnlyHint === false).map((t) => t.name),
  monitorPreviewTool.name,
];

/** The one tool that cannot run without OCTEN_MCP_CONFIRM_SECRET. */
export const NEEDS_SECRET = "monitor_delete";

/** Parse a comma list of group names; `undefined` for absent or empty. */
export function parseToolsets(raw: string | null | undefined): { toolsets?: ToolGroup[] } | { error: string } {
  if (raw === null || raw === undefined || raw.trim() === "") return {};
  const asked = [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];
  const bad = asked.filter((g) => !Object.hasOwn(TOOL_GROUPS, g));
  if (bad.length || !asked.length) {
    return { error: `Unknown tool group${bad.length > 1 ? "s" : ""}: ${bad.map((b) => JSON.stringify(b)).join(", ")}. Available: ${Object.keys(TOOL_GROUPS).join(", ")}.` };
  }
  return { toolsets: asked as ToolGroup[] };
}

/** `true`/`1` on, `false`/`0` or absent off; anything else is an error. */
export function parseReadOnly(raw: string | null | undefined): { readOnly: boolean } | { error: string } {
  if (raw === null || raw === undefined || raw.trim() === "") return { readOnly: false };
  const v = raw.trim().toLowerCase();
  if (v === "true" || v === "1") return { readOnly: true };
  if (v === "false" || v === "0") return { readOnly: false };
  return { error: `read_only must be true or false, got ${JSON.stringify(raw)}.` };
}

const secrets = new Map<string, Buffer | null>();
/** Resolved once per transport, so a stdio fallback secret stays stable and the warning prints once. */
export function secretFor(transport: "stdio" | "http"): Buffer | null {
  if (!secrets.has(transport)) {
    const s = confirmSecret(transport);
    secrets.set(transport, s);
    if (!s) {
      console.error("[octen-mcp] confirm_secret_missing: OCTEN_MCP_CONFIRM_SECRET is not set (or shorter than 32 bytes); " +
        "monitor_delete is off (it needs a signed confirmation); the other monitor tools are served.");
    }
  }
  return secrets.get(transport)!;
}

const enabledTools = allTools.filter((t) => BETA_TOOLS_ENABLED || !BETA_TOOL_NAMES.has(t.name));

/**
 * Every tool this process can serve, after the Beta switch.
 *
 * Exported so the transport can reject an unknown name in a per-connection
 * tool selection *before* building a server, and say which names are real. A
 * selection must never be a way around the Beta switch, so a Beta tool that is
 * switched off is absent here and cannot be selected.
 */
export const AVAILABLE_TOOL_NAMES: readonly string[] = enabledTools.map((t) => t.name);

/**
 * Every tool name this build knows, Beta switch ignored.
 *
 * Exists only so a refusal can tell the two cases apart. Answering
 * `?tools=image_search` on a Beta-off deployment with "Unknown tool name" is
 * false — the name is real, it is this deployment that does not serve it — and
 * it sends whoever reads the message hunting for a typo that is not there.
 * Both are still refused; only the sentence differs.
 */
export const KNOWN_TOOL_NAMES: readonly string[] = allTools.map((t) => t.name);

// Monotonic per process, shared across per-request server instances in HTTP
// mode, so "call #N" in the trace stays a process-wide sequence.
let callSeq = 0;

export interface CreateServerOptions {
  /**
   * Resolves the credential for one call. Bound per server instance: stdio
   * builds one server whose key comes from the environment; the HTTP entry
   * builds a server per request with the header key closed over — module
   * state would hand one tenant's key to another's request.
   */
  getApiKey: () => string | undefined;
  transport: "stdio" | "http";
  /**
   * Client-identifying headers for this connection, bound the same way as
   * {@link getApiKey} and for the same reason: the HTTP entry builds a server
   * per request, so a closure keeps one caller's address off another's call.
   */
  getForwardHeaders?: () => Record<string, string> | undefined;
  /** `json` returns the API's JSON response from the search, extract and agent tools; see {@link HandlerContext.output}. */
  output?: OutputFormat;
  /** HTTP only; see {@link HandlerContext.responseSettled}. */
  responseSettled?: Promise<void>;
  /** HTTP only; see {@link HandlerContext.closeResponse}. */
  closeResponse?: () => void;
  /**
   * Restrict this server instance to these tool names; omitted means all.
   *
   * Per instance rather than per process, because the HTTP transport builds a
   * fresh server for every request and can therefore honour a different
   * selection per connection. The saving is context, not capability: a client
   * loads every advertised tool's full schema into the model's context, so a
   * caller who only wants `search` should not have to carry the description of
   * five tools it will never call.
   *
   * Callers are expected to have validated the names against
   * {@link AVAILABLE_TOOL_NAMES} — this only filters.
   */
  tools?: readonly string[];
  /** Tool groups to serve; with `tools`, the union of both. Neither given: every group. */
  toolsets?: readonly ToolGroup[];
  /** Drop {@link WRITE_TOOL_NAMES}. */
  readOnly?: boolean;
}

export function createOctenServer(opts: CreateServerOptions): Server {
  const server = new Server(
    {
      name: "octen-mcp",
      version: VERSION,
      // Branding surface for connector directories and client UIs — the
      // fields those directories read. Purely declarative.
      title: "Octen",
      websiteUrl: "https://octen.ai",
      icons: [{ src: "https://octen.ai/favicon.ico", mimeType: "image/x-icon" }],
    },
    {
      capabilities: {
        tools: {}, // we expose tools (not resources or prompts in v1)
      },
    }
  );

  const secret = secretFor(opts.transport);
  const readOnly = opts.readOnly === true;
  const narrowed = opts.tools || opts.toolsets;
  const wanted = new Set<string>([
    ...(opts.tools ?? []),
    ...(opts.toolsets ?? []).flatMap((g) => TOOL_GROUPS[g]),
  ]);
  // A billed submit is useless without the tool that reads its answer back.
  if (wanted.has(searchAgentTool.name)) wanted.add(searchAgentResultTool.name);
  const selected = enabledTools
    .filter((t) => !narrowed || wanted.has(t.name))
    .filter((t) => !readOnly || !WRITE_TOOL_NAMES.includes(t.name))
    // Without the signing secret only the delete, which needs a confirmation token, cannot be served.
    .filter((t) => secret !== null || t.name !== NEEDS_SECRET);
  const selectedNames = new Set(selected.map((t) => t.name));
  const byName = new Map(selected.map((t) => [t.name, t]));

  // 1. List available tools — clients call this first to discover what we offer.
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: selected,
  }));

  // 2. Dispatch tool calls.
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const { name, arguments: args } = req.params;

    // Stamp the moment the call reached this process, before any of our work.
    //
    // This is the measurement that settles who owns a slow call. Subtract this
    // timestamp from the one the MCP client recorded when it issued the tool
    // call, and the difference is time spent entirely outside octen-mcp — in
    // the host, or in whatever relays between them. Without it, a client-side
    // stopwatch attributes that delay to us by default, because we are the
    // last thing in the chain that reports anything at all.
    const seq = ++callSeq;
    const receivedAt = Date.now();
    logEvent("call_received", { seq, tool: name, transport: opts.transport },
      `call #${seq} received tool=${name} transport=${opts.transport}`);

    // In a `finally`, not around each return: the beta-disabled and
    // unknown-tool branches return without touching the switch, and a handler
    // that throws (anything not an OctenHttpError is deliberately rethrown)
    // skipped it entirely. Each of those logged "received" and never
    // "returning", so scanning the trace for calls that never came back — the
    // reason the pair exists — produced false hangs.
    const finish = () =>
      logEvent("call_returning", { seq, tool: name, handler_ms: Date.now() - receivedAt },
        `call #${seq} returning tool=${name} handler_total=${Date.now() - receivedAt}ms`);

    const ctx: HandlerContext = {
      apiKey: opts.getApiKey(),
      transport: opts.transport,
      forward: opts.getForwardHeaders?.(),
      signal: extra.signal,
      output: opts.output,
      responseSettled: opts.responseSettled,
      closeResponse: opts.closeResponse,
    };
    const progressToken = req.params._meta?.progressToken;
    if (progressToken !== undefined) {
      ctx.sendProgress = (progress, message) =>
        extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress, message } });
    }

    try {
      if (!BETA_TOOLS_ENABLED && BETA_TOOL_NAMES.has(name)) {
        return {
          isError: true,
          content: [
            { type: "text", text: `Tool "${name}" is disabled: Beta tools are turned off via OCTEN_ENABLE_BETA_TOOLS.` },
          ],
        };
      }

      // Enforced on the call path too, not only in the listing. A selection
      // that merely hid tools would be decoration: nothing stops a client from
      // calling a name it was never shown, and a caller who narrowed the set
      // for cost or blast-radius reasons would be getting neither.
      if (!selectedNames.has(name)) {
        return {
          isError: true,
          content: [{
            type: "text",
            text: AVAILABLE_TOOL_NAMES.includes(name)
              ? `Tool "${name}" exists but is not enabled for this connection ` +
                `(enabled: ${[...selectedNames].join(", ")}).`
              : `Unknown tool: ${name}`,
          }],
        };
      }

      // Against the tool's own advertised schema, not a copy of its rules —
      // a duplicated rule set drifts the first time someone edits a schema,
      // and drifts silently. The SDK does not do this for us: measured,
      // `count: 999999` against `maximum: 100` was forwarded upstream intact.
      const schemaError = validateArgs(byName.get(name)?.inputSchema, args ?? {});
      if (schemaError) {
        return { isError: true, content: [{ type: "text", text: `Invalid arguments for \`${name}\`: ${schemaError}` }] };
      }

      switch (name) {
        case "search":
          return await handleSearch(args ?? {}, ctx);
        case "news_search":
          return await handleNewsSearch(args ?? {}, ctx);
        case "business_search":
          return await handleBusinessSearch(args ?? {}, ctx);
        case "place_search":
          return await handlePlaceSearch(args ?? {}, ctx);
        case "pulse_search":
          return await handlePulseSearch(args ?? {}, ctx);
        case "broad_search":
          return await handleBroadSearch(args ?? {}, ctx);
        case "premier_search":
          return await handlePremierSearch(args ?? {}, ctx);
        case "extract":
          return await handleExtract(args ?? {}, ctx);
        case "image_search":
          return await handleImageSearch(args ?? {}, ctx);
        case "design_search":
          return await handleDesignSearch(args ?? {}, ctx);
        case "video_search":
          return await handleVideoSearch(args ?? {}, ctx);
        case "monitor_list":
          return await handleMonitorList(args ?? {}, ctx);
        case "monitor_get":
          return await handleMonitorGet(args ?? {}, ctx);
        case "monitor_runs":
          return await handleMonitorRuns(args ?? {}, ctx);
        case "monitor_run":
          return await handleMonitorRun(args ?? {}, ctx);
        case "monitor_events":
          return await handleMonitorEvents(args ?? {}, ctx);
        case "monitor_preview":
          return await handleMonitorPreview(args ?? {}, ctx, secret);
        case "monitor_create":
          return await handleMonitorCreate(args ?? {}, ctx);
        case "monitor_update":
          return await handleMonitorUpdate(args ?? {}, ctx);
        case "monitor_delete":
          return await handleMonitorDelete(args ?? {}, ctx, secret);
        case "monitor_trigger":
          return await handleMonitorTrigger(args ?? {}, ctx);
        case "search_agent":
          return await handleSearchAgent(args ?? {}, ctx);
        case "search_agent_result":
          return await handleSearchAgentResult(args ?? {}, ctx);
        /* c8 ignore next 8 -- unreachable: the membership check above rejects
           any name not in this switch. Kept so that adding a tool to the
           roster without a case here fails loudly rather than falling through
           to whatever the last case happened to be. */
        default:
          // MCP convention: return an error result, don't throw.
          return {
            isError: true,
            content: [
              { type: "text", text: `Tool "${name}" is advertised but not wired up — this is a bug in octen-mcp.` },
            ],
          };
      }
    } finally {
      finish();
    }
  });

  return server;
}
