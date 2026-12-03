/**
 * Every Monitor API call goes through {@link monitorCall}: one place for the
 * envelope rules, the per-code hints, uncertain-write wording and secret
 * stripping, so the tool handlers only decide what to send and how to render.
 */
import {
  OctenHttpError,
  bodyReadFailure,
  isOctenEnvelope,
  missingKeyMessage,
  nonEnvelopeFailure,
  requestJson,
  type HandlerContext,
  type RequestJsonOptions,
} from "./http.js";

// Same default as @octen.ai/sdk 0.5.0 (dist/index.js DEFAULT_TIMEOUT_MS = 3e4).
const MONITOR_TIMEOUT_SEC = 30;

/** One actionable sentence per error code, checked against the API reference on 2026-12-02. */
export const MONITOR_HINTS: Record<number, string> = {
  400104: "The shortest schedule interval is 5m.",
  400101: "The account is at the documented limit of 30 monitors; delete one it no longer needs, or reuse an existing one.",
  400107: "A required field is missing or a value is invalid; fix the arguments and try again.",
  403: "The account balance is too low; top up first. A monitor paused for low balance stays paused after a top-up until it is resumed.",
  404101: "No monitor with this id; check the id with monitor_list.",
  404102: "No run with this id for this monitor; check it with monitor_runs.",
  409101: "The previous run is still queued or running; wait for it to finish.",
  409102: "Another request changed the monitor at the same time; read it again with monitor_get and preview the change again.",
  409103: "The monitor is paused; resume it first (ask the user, then monitor_update with status active).",
  429101: "Less than 3 seconds since this monitor's last manual run; wait 3 seconds and try again.",
};

export type MonitorResult =
  | { ok: true; data: any; requestId?: string }
  | { ok: false; text: string; code?: number; uncertain?: boolean };

export interface MonitorRequest {
  method: RequestJsonOptions["method"];
  path: string;
  query?: RequestJsonOptions["query"];
  body?: unknown;
  write: boolean;
  label: string;
  /** Sentence telling the caller how to find out whether an uncertain write took effect. */
  check?: string;
}

/** Deep copy without any `webhook.secret`: the signing secret must never reach the model; user fields named `secret` stay. */
export function stripSecrets<T>(v: T, parent = ""): T {
  if (Array.isArray(v)) return v.map((x) => stripSecrets(x, parent)) as T;
  if (v && typeof v === "object") {
    // fromEntries creates own data properties, so a user key named __proto__ survives.
    return Object.fromEntries(Object.entries(v as Record<string, unknown>)
      .filter(([k]) => !(parent === "webhook" && k === "secret"))
      .map(([k, val]) => [k, stripSecrets(val, k)])) as T;
  }
  return v;
}

/** An id the caller supplied, as exactly one path segment. */
export function encodeId(id: string): string {
  return encodeURIComponent(id);
}

// /monitors may be served by another service than search; a deployment that calls services directly sets this.
const MONITOR_API_BASE = (process.env.OCTEN_MONITOR_API_URL ?? "").replace(/\/+$/, "") || undefined;
const MONITOR_URL_SETTING = MONITOR_API_BASE ? "OCTEN_MONITOR_API_URL" : "OCTEN_API_URL";
// A 404 that is not Octen's usually means the origin does not serve /monitors.
const ROUTE_HINT = ` If \`${MONITOR_URL_SETTING}\` is set, check that it points at the service that serves /monitors.`;

export async function monitorCall(ctx: HandlerContext | undefined, req: MonitorRequest): Promise<MonitorResult> {
  // Same rule as the search handlers: a transport's ctx is authoritative, no env fallback.
  // `.` and `..` survive encodeURIComponent and would be resolved to another route.
  if (req.path.split("/").some((seg) => seg === "." || seg === "..")) {
    return { ok: false, text: `${req.label}: invalid id; use an id returned by monitor_list or monitor_runs.` };
  }
  const apiKey = ctx ? ctx.apiKey : process.env.OCTEN_API_KEY;
  if (!apiKey) return { ok: false, text: missingKeyMessage(ctx) };

  let resp: Response;
  try {
    resp = await requestJson({
      apiKey,
      forward: ctx?.forward,
      method: req.method,
      path: req.path,
      query: req.query,
      body: req.body,
      label: req.label,
      defaultTimeoutSec: MONITOR_TIMEOUT_SEC,
      canRaiseTimeout: false,
      retry: req.write ? "write" : "read",
      base: MONITOR_API_BASE,
    });
  } catch (e) {
    if (!(e instanceof OctenHttpError)) throw e;
    if (e.uncertain) {
      return {
        ok: false,
        uncertain: true,
        text: `Outcome unknown: ${e.message}. The request may already have taken effect; do not send it again blindly. ` +
          (req.check ?? "Check the current state with monitor_get or monitor_list first."),
      };
    }
    return { ok: false, text: e.message };
  }

  let data: any;
  try {
    data = await resp.json();
  } catch (e) {
    const text = bodyReadFailure(req.label, resp, e) + (resp.status === 404 && e instanceof SyntaxError ? ROUTE_HINT : "");
    // A torn body after a write is as uncertain as a reset: the API may have acted on it.
    return req.write
      ? { ok: false, uncertain: true, text: `Outcome unknown: ${text}. The request may already have taken effect. ${req.check ?? ""}`.trim() }
      : { ok: false, text };
  }

  // After a write, a redirect, a 5xx or an answer that is not Octen's says nothing about whether it was applied.
  const ambiguous = req.write && (
    (resp.status >= 300 && resp.status < 400) || resp.status >= 500 || !isOctenEnvelope(data));
  const failure = envelopeFailure(req, resp, data);
  if (failure && ambiguous) {
    return {
      ok: false, uncertain: true, code: failure.code,
      text: `Outcome unknown: ${failure.text}. The request may already have taken effect; do not send it again blindly. ` +
        (req.check ?? "Check the current state with monitor_get or monitor_list first."),
    };
  }
  if (failure) return { ok: false, ...failure };
  return { ok: true, data: stripSecrets(data?.data), requestId: data?.request_id };
}

function envelopeFailure(req: MonitorRequest, resp: Response, data: any): { text: string; code?: number } | null {
  if (isOctenEnvelope(data) && typeof data.code === "number" && data.code !== 0) {
    const hint = MONITOR_HINTS[data.code];
    return {
      code: data.code,
      text: `${req.label}: code=${data.code} msg=${data.msg ?? data.message ?? "(no msg)"}` +
        (data.request_id ? ` request_id=${data.request_id}` : "") +
        (hint ? ` — ${hint}` : ""),
    };
  }

  const outage = nonEnvelopeFailure(req.label, resp, data, MONITOR_URL_SETTING);
  if (!outage) return null;
  return { text: resp.status === 404 && !isOctenEnvelope(data) ? outage + ROUTE_HINT : outage };
}
