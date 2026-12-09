import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { nonEnvelopeFailure } from "./http.js";

/**
 * How a tool returns a successful answer: Markdown written for a model
 * (`text`, the default), or the API's JSON response unchanged (`json`) for
 * clients that parse the result into fields.
 */
export type OutputFormat = "text" | "json";

/** `?output=` on the HTTP transport. Absent or blank means `text`. */
export function parseOutput(raw: string | null | undefined): { output: OutputFormat } | { error: string } {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "" || v === "text") return { output: "text" };
  if (v === "json") return { output: "json" };
  return { error: `output must be json or text, got ${JSON.stringify(raw)}.` };
}

/** The API's response as the tool's only text content. */
export function jsonResult(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}

/** {@link jsonResult}, unless the body is not Octen's (a gateway's error page or outage). */
export function jsonResponse(label: string, resp: Parameters<typeof nonEnvelopeFailure>[1], data: unknown): CallToolResult {
  const outage = nonEnvelopeFailure(label, resp, data);
  return outage ? { isError: true, content: [{ type: "text", text: outage }] } : jsonResult(data);
}
