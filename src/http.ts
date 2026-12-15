/**
 * Shared HTTP layer for every Octen API call.
 *
 * Node's built-in `fetch` uses undici's *global* dispatcher, whose defaults are
 * tuned for short-lived scripts, not for a long-running MCP server that fires a
 * request every few minutes:
 *
 *  - `keepAliveTimeout` is 4s, so a socket idle longer than that is closed and
 *    the next tool call pays a full TCP + TLS handshake again. Measured against
 *    api.octen.ai, four calls spanning 16s of idle: 785ms per post-idle call
 *    over 3 connections, against 272ms over 1 once the socket is held. The
 *    handshake was ~515ms, about 65% of a call whose server-side latency is
 *    ~1ms. Agent tool calls are almost always more than 4s apart, so nearly
 *    every call paid it.
 *  - the proxy environment (`HTTPS_PROXY` & co.) is ignored entirely, unlike
 *    curl / most SDKs, so behind a corporate proxy the server cannot reach the
 *    API at all while every other tool on the machine can.
 *  - there is no connect timeout the caller can reason about, and a stalled
 *    request hangs on undici's 300s `headersTimeout` — which the agent sees as
 *    a tool call that never returns rather than as an error.
 *
 * On top of the dispatcher this module centralises what every call site was
 * doing by hand (and getting wrong): a default timeout, retrying connection
 * failures, and — most importantly — reporting `err.cause`. `fetch` rejects
 * with a bare `TypeError: fetch failed`; the actual reason (ECONNRESET,
 * UND_ERR_CONNECT_TIMEOUT, ENOTFOUND, …) only exists on `err.cause.code`, and
 * dropping it is what made support tickets undiagnosable.
 *
 * The `fetch` itself must come from the same packaged undici as the
 * dispatcher, never from the host's global. The global fetch is backed by
 * whatever undici the running Node embeds, and handing it a dispatcher built
 * from ours couples two undici versions across their dispatch-handler
 * protocol. undici 8 (embedded from Node 26) removed the legacy handler
 * compatibility that v7 still carried, so a v6 dispatcher is rejected at
 * validation — `InvalidArgumentError: invalid onError method` — before any
 * bytes are sent, failing 100% of calls on those hosts (0.4.1 in the field).
 * Same-origin fetch + dispatcher makes the HTTP stack self-contained and
 * immune to whatever the host Node embeds.
 */
import type { OutputFormat } from "./output.js";
import { fetch as undiciFetch, Agent, EnvHttpProxyAgent, type Dispatcher } from "undici";
import { randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";

/**
 * Read here rather than imported from `server.ts`: that module imports every
 * tool handler, which imports this one, so taking the constant from there would
 * close a cycle for the sake of one string.
 */
const MCP_VERSION: string =
  (createRequire(import.meta.url)("../package.json") as { version: string }).version;

/**
 * Read an integer env override, falling back when unset or unusable.
 *
 * The fallback on garbage is the whole point: a bare `Number(env)` yields NaN,
 * and NaN silently disables whatever it configures — every comparison against
 * it is false, so a size cap stops capping and a deadline is never reached.
 * That failure is invisible until the moment the limit was supposed to save
 * you, so it must not be reachable by typo.
 *
 * `min` exists because 0 is meaningful for some settings and catastrophic for
 * others: `PORT=0` legitimately means "pick an ephemeral port", while a
 * timeout of 0 would be a broken config dressed up as a valid one.
 */
export function envInt(name: string, fallback: number, min = 1): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
}

const FALSEY = ["false", "0", "off", "no"];

function envFlag(name: string): boolean {
  const v = (process.env[name] ?? "").trim().toLowerCase();
  return v !== "" && !FALSEY.includes(v);
}

/** Same, for flags that are on unless explicitly switched off. */
function envFlagDefaultOn(name: string): boolean {
  return !FALSEY.includes((process.env[name] ?? "").trim().toLowerCase());
}

export const DEBUG = envFlag("OCTEN_MCP_DEBUG");

/**
 * Debug output MUST go to stderr — stdout carries the MCP protocol framing and
 * anything written there corrupts the session.
 *
 * Every line is stamped with a wall-clock UTC timestamp. That is not cosmetic:
 * diagnosing a report like the one that prompted this release means aligning
 * our log against the client's own session log and against server-side receive
 * times, and a duration without an absolute time cannot be aligned with
 * anything.
 */
/**
 * `OCTEN_MCP_LOG=json` — structured JSON lines, for a hosted deployment's log
 * pipeline. Off by default so stdio installs keep the human-readable format.
 */
const LOG_JSON = (process.env.OCTEN_MCP_LOG ?? "").trim().toLowerCase() === "json";

/** Whether any tracing is emitted: debug mode (human text) or hosted mode (JSON). */
export const LOGGING = DEBUG || LOG_JSON;

/**
 * One trace event, rendered per mode: a JSON line under `OCTEN_MCP_LOG=json`,
 * the established human-readable line otherwise. Fields with `undefined`
 * values are dropped so JSON lines stay dense. The API key must never appear
 * in `fields` — only its 8-char prefix (CI asserts this).
 */
export function logEvent(event: string, fields: Record<string, unknown>, text?: string): void {
  if (!LOGGING) return;
  if (LOG_JSON) {
    const clean: Record<string, unknown> = { ts: new Date().toISOString(), event };
    for (const [k, v] of Object.entries(fields)) if (v !== undefined) clean[k] = v;
    process.stderr.write(JSON.stringify(clean) + "\n");
  } else {
    process.stderr.write(
      `[octen-mcp ${new Date().toISOString()}] ${text ?? `${event} ${JSON.stringify(fields)}`}\n`
    );
  }
}

export function debug(msg: string): void {
  logEvent("debug", { msg }, msg);
}

/**
 * Connection-phase tracing.
 *
 * The single most useful thing to know about a slow or failed call is whether
 * it re-established a connection, and where that establishment died. undici
 * publishes this on diagnostics channels; without it a debug line can say a
 * call took 900ms but not that 640ms of it was a TLS handshake we should not
 * have needed.
 *
 * Subscriptions are installed only when tracing is on (debug or hosted JSON
 * mode) so the untraced path carries no cost.
 */
/** Per-call connection bookkeeping. See {@link connectTrace}. */
interface CallTrace {
  attempts: number;
  established: number;
  startedAt: number;
}

/**
 * Connection state is tracked per call, not per module.
 *
 * The obvious implementation — module-level counters, snapshotted before the
 * request and diffed after — is wrong here, and wrong in a way that only shows
 * up under the conditions this tracing exists to diagnose. Tool calls run
 * concurrently (the MCP SDK dispatches each without awaiting the last), so a
 * connection opened for request B lands between request A's snapshot and A's
 * check, and A reports B's connection as its own. Observed while testing:
 * `status=200 socket=connect-failed` on a call that reused a healthy socket,
 * and a 500ms handshake logged as 11ms because a second connect overwrote the
 * shared start time.
 *
 * `AsyncLocalStorage` fixes the attribution: undici raises the connect
 * diagnostics inside the async context of whichever request triggered the
 * connection, so each call sees only its own. Verified with three concurrent
 * requests whose `connected` events arrive out of order — each is still
 * credited to the right caller, and a fourth call reusing the socket correctly
 * records no connection attempt at all.
 */
const connectTrace = new AsyncLocalStorage<CallTrace>();

/**
 * How this request got its socket. Reported on success *and* failure, because
 * the same error code means different things either side of it: a reused socket
 * that fails is a stale keep-alive connection (ours to fix), a fresh connect
 * that fails is the network refusing us (not ours). Needs both counters — a
 * failed connect never increments `established`, so reading that alone reports
 * a connection that was never made as "reused".
 */
function socketKind(): string {
  const t = connectTrace.getStore();
  if (!t || t.attempts === 0) return "reused";
  return t.established > 0 ? "new" : "connect-failed";
}

/** Monotonic label for connections, purely so log lines can be told apart. */
let connectSeq = 0;

if (LOGGING) {
  const dc = await import("node:diagnostics_channel");
  dc.channel("undici:client:beforeConnect").subscribe(() => {
    const t = connectTrace.getStore();
    if (t) { t.attempts++; t.startedAt = Date.now(); }
  });
  dc.channel("undici:client:connected").subscribe((evt: any) => {
    const t = connectTrace.getStore();
    if (t) t.established++;
    const host = evt?.connectParams?.host ?? "?";
    const s = evt?.socket;
    const seq = ++connectSeq;
    const connect_ms = t?.startedAt ? Date.now() - t.startedAt : undefined;
    // The peer address is the field that matters most when the origin is
    // anycast: api.octen.ai resolves to whichever edge is nearest the client,
    // so "which edge did this machine actually reach" is not answerable from
    // the hostname, and an edge-local problem is invisible without it.
    const peer = s?.remoteAddress ? `${s.remoteAddress}:${s.remotePort}` : undefined;
    const tls = s?.getProtocol?.() || undefined;
    const alpn = s?.alpnProtocol || undefined;
    logEvent("connect", { seq, host, connect_ms, peer, tls, alpn },
      `connect #${seq} established to ${host}` +
      (connect_ms !== undefined ? ` in ${connect_ms}ms` : "") +
      (peer ? ` peer=${peer}` : "") + (tls ? ` tls=${tls}` : "") + (alpn ? ` alpn=${alpn}` : ""));
  });
  dc.channel("undici:client:connectError").subscribe((evt: any) => {
    const t = connectTrace.getStore();
    const err = evt?.error;
    const p = evt?.connectParams;
    const connect_ms = t?.startedAt ? Date.now() - t.startedAt : undefined;
    const code = err?.code ?? err?.name ?? "?";
    const host = p?.hostname ?? "?";
    const peer = err?.address ? `${err.address}${err.port ? ":" + err.port : ""}` : undefined;
    logEvent("connect_failed", { connect_ms, code, host, peer, msg: err?.message },
      `connect FAILED` + (connect_ms !== undefined ? ` after ${connect_ms}ms` : "") +
      ` code=${code} host=${host}` + (peer ? ` peer=${peer}` : "") + ` ${err?.message ?? ""}`);
  });
}

const PROXY_ENV = ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY"];
const proxyConfigured = PROXY_ENV.some((k) => (process.env[k] ?? "").trim() !== "");

const agentOptions: Agent.Options = {
  // Hold idle sockets long enough to span the gap between agent tool calls, but
  // strictly below what the origin will tolerate.
  //
  // 60s is measured, not chosen: against api.octen.ai a socket idle for 30s and
  // 60s is still usable, while at 90s the origin has already closed it and the
  // next call re-handshakes (816ms vs 268ms). The edge is Azure Front Door,
  // whose documented client idle timeout is 90s, and it does not advertise a
  // `Keep-Alive` hint we could follow instead — so the ceiling has to be set
  // here.
  //
  // Overshooting is not harmless: every idle gap past the origin's threshold
  // leaves us dispatching onto a socket the peer has already closed, and the
  // resulting ECONNRESET is exactly the case a retry cannot distinguish from a
  // mid-flight failure. Point `OCTEN_API_URL` at a different origin and this is
  // the knob to re-measure.
  keepAliveTimeout: envInt("OCTEN_KEEP_ALIVE_MS", 60_000),
  keepAliveMaxTimeout: envInt("OCTEN_KEEP_ALIVE_MAX_MS", 600_000),
  connectTimeout: envInt("OCTEN_CONNECT_TIMEOUT_MS", 10_000),
  // HTTP/2 measured no better than 1.1 for this workload (one request in
  // flight at a time) and is not reliable through every CONNECT proxy, so it
  // stays opt-in.
  allowH2: envFlag("OCTEN_HTTP2"),
};

/**
 * curl accepts a proxy without a scheme (`proxy.corp:8080`) and so do most
 * corporate setups' muscle memory; undici requires one and throws without it.
 */
function normalizeProxy(raw: string | undefined): string | undefined {
  const v = (raw ?? "").trim();
  if (!v) return undefined;
  return /^[a-z0-9+.-]+:\/\//i.test(v) ? v : `http://${v}`;
}

/**
 * `EnvHttpProxyAgent` honours HTTP_PROXY / HTTPS_PROXY / NO_PROXY the way the
 * rest of the ecosystem does; the plain `Agent` avoids its per-request proxy
 * lookup when no proxy is configured.
 *
 * Construction is guarded because it happens at module load: undici rejects a
 * proxy URL it cannot parse — a `socks5://` proxy, say — by throwing
 * synchronously, and an uncaught throw here would take the whole server down at
 * startup, killing all six tools over a variable that 0.3.7 simply ignored. A
 * misconfigured proxy must degrade to "this one feature is unavailable", never
 * to "the server does not start".
 *
 * undici prints an "experimental" warning for the proxy agent on stderr — which
 * only fires when a proxy is actually configured, and reads as a useful "proxy
 * path is engaged" signal there. stderr is safe: stdout carries MCP framing.
 */
function buildDispatcher(): Dispatcher {
  if (!proxyConfigured) return new Agent(agentOptions);
  try {
    return new EnvHttpProxyAgent({
      ...agentOptions,
      httpProxy: normalizeProxy(process.env.http_proxy ?? process.env.HTTP_PROXY),
      httpsProxy: normalizeProxy(process.env.https_proxy ?? process.env.HTTPS_PROXY),
      noProxy: process.env.no_proxy ?? process.env.NO_PROXY,
    });
  } catch (e) {
    process.stderr.write(
      `[octen-mcp] proxy environment is set but unusable (${(e as Error).message}); ` +
      `continuing with direct connections. Supported: http:// and https:// proxies.\n`
    );
    return new Agent(agentOptions);
  }
}

/**
 * Exported so every outbound call in this process shares it — including the
 * OAuth side's JWKS and resolve-key calls. A `fetch` without it falls back to
 * undici's global dispatcher, which is precisely the untuned configuration
 * this module was written to escape: proxy environment ignored, 4s keep-alive.
 * A second, differently-configured HTTP path is how "the proxy fix" ends up
 * covering only some of the requests.
 */
export const dispatcher: Dispatcher = buildDispatcher();

/**
 * Test seam only. The suite scripts outcomes (a scripted ECONNRESET, a
 * TimeoutError, a canned envelope) that MockAgent cannot express while the
 * assertions still need the raw `init` — signal identity across the retry,
 * the dispatcher being attached. Production code must never call this;
 * calling it with no argument restores the packaged fetch.
 */
let fetchImpl: typeof undiciFetch = undiciFetch;

export function _setFetchForTests(f?: typeof undiciFetch): void {
  fetchImpl = f ?? undiciFetch;
}

logEvent("startup", {
  dispatcher: proxyConfigured ? "EnvHttpProxyAgent" : "Agent",
  keepalive_ms: agentOptions.keepAliveTimeout,
  connect_timeout_ms: agentOptions.connectTimeout,
  h2: agentOptions.allowH2,
},
  `dispatcher=${proxyConfigured ? "EnvHttpProxyAgent" : "Agent"} ` +
  `keepAlive=${agentOptions.keepAliveTimeout}ms connect=${agentOptions.connectTimeout}ms ` +
  `h2=${agentOptions.allowH2}`);

/**
 * Failures worth one retry.
 *
 * The first group cannot have reached the server — the connection was never
 * established — so retrying them is unambiguously safe.
 *
 * The second group is ambiguous, and the distinction matters enough to state
 * plainly: undici raises `ECONNRESET` / `UND_ERR_SOCKET` whenever the socket
 * errors, whether that happened before the request was written or after the
 * server had already begun acting on it. The case we specifically need to
 * cover is the keep-alive race — the origin reaping an idle socket exactly as
 * we dispatch on it, which raising `keepAliveTimeout` to 240s makes *more*
 * likely, not less — and that case is indistinguishable from a mid-flight
 * reset by error code alone.
 *
 * We retry them anyway. These endpoints are read-only queries, so a duplicate
 * costs quota rather than correctness, and the availability win is large (in
 * the field report that prompted this, five of five manual retries succeeded).
 * But it is a duplicate *billed* call, and for `broad_search` that means its
 * whole server-side fan-out runs twice. Set `OCTEN_RETRY=off` to disable.
 */
const RETRY_BACKOFF_MS = 250;
/** Below this much remaining budget, a second connection attempt is pointless. */
const MIN_RETRY_BUDGET_MS = 1_000;

const RETRYABLE_PRE_SEND = ["ECONNREFUSED", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"];
const RETRYABLE_AMBIGUOUS = ["ECONNRESET", "EPIPE", "ETIMEDOUT", "UND_ERR_SOCKET"];
const RETRYABLE_CODES = new Set(
  envFlagDefaultOn("OCTEN_RETRY")
    ? [...RETRYABLE_PRE_SEND, ...RETRYABLE_AMBIGUOUS]
    : []
);
// A write may only be resent when it cannot have reached the API: a second
// create after an ambiguous reset can leave two billed monitors.
const RETRYABLE_WRITE_CODES = new Set(envFlagDefaultOn("OCTEN_RETRY") ? RETRYABLE_PRE_SEND : []);

/** Pull the useful diagnosis out of a `fetch` rejection. */
function describeError(e: unknown): { code: string; detail: string } {
  const err = e as (Error & { cause?: any }) | undefined;
  const cause = err?.cause;
  // `AggregateError` (happy-eyeballs: every address failed) hides the real
  // codes one level further down.
  const subs: any[] = Array.isArray(cause?.errors) ? cause.errors : [];
  const sub = subs[0];
  const code: string = cause?.code ?? sub?.code ?? err?.name ?? "UNKNOWN";
  const parts = [`code=${code}`];
  // Happy Eyeballs tries every address; when IPv6 and IPv4 fail differently,
  // reporting only the first hides half the diagnosis — and "IPv6 blackholed,
  // IPv4 fine" is exactly the shape that gets misread as a server problem.
  if (subs.length > 1) {
    const others = [...new Set(subs.slice(1).map((e) => e?.code).filter(Boolean))];
    if (others.length) parts.push(`also=${others.join(",")}`);
  }
  const message = cause?.message ?? err?.message;
  if (message) parts.push(`cause=${message}`);
  const address = cause?.address ?? sub?.address;
  if (address) parts.push(`address=${address}${cause?.port ?? sub?.port ? `:${cause?.port ?? sub?.port}` : ""}`);
  if (proxyConfigured) parts.push("proxy=env");
  return { code, detail: parts.join(" ") };
}

export interface PostJsonOptions {
  /** API path, e.g. `/search`. */
  path: string;
  /** Request body, serialised as JSON. */
  body: unknown;
  /** Human-readable API name used in error messages, e.g. `Octen Search`. */
  label: string;
  /** Caller-supplied timeout in seconds; falls back to `defaultTimeoutSec`. */
  timeoutSec?: number;
  /** Applied when the caller passes no timeout. */
  defaultTimeoutSec: number;
  /** {@link HandlerContext.forward} — copied onto the outbound request. */
  forward?: Record<string, string>;
  /**
   * Credential for this call. Comes from the process environment under stdio,
   * and from the request headers under the HTTP transport, where one process
   * serves many keys — which is why it travels per call rather than living at
   * module level. Callers verify presence before calling; this layer only
   * forwards it.
   */
  apiKey: string;
  /**
   * Whether raising `timeout` would actually buy more headroom. False when the
   * effective value already sits at the schema maximum — `broad_search`
   * defaults to 60s and cannot go higher — so we don't advise an agent to turn
   * a knob that is already at its stop.
   */
  canRaiseTimeout?: boolean;
}

/**
 * Classify a `resp.json()` rejection into a message that names what actually
 * happened. Body reads can fail three distinct ways, and two of them are not
 * parse errors:
 *
 *  - the shared deadline aborts a stalled read (`TimeoutError`/`AbortError`);
 *  - the connection dies mid-body — RST, FIN, or a Content-Length the origin
 *    never honored. undici surfaces these as a bare `TypeError: terminated`
 *    with the diagnosis on `cause.code` (ECONNRESET, UND_ERR_SOCKET,
 *    UND_ERR_RES_CONTENT_LENGTH_MISMATCH), exactly the `err.cause` pattern
 *    this module exists to unwrap;
 *  - the bytes are genuinely not JSON (`SyntaxError`).
 *
 * Centralised because the first fix for this lived as five identical
 * copy-pasted catch blocks, and its own review found the second bullet missing
 * from every one of them.
 *
 * No "raise `timeout`" advice on any branch: a stalled or torn-down stream is
 * indistinguishable from a slow one at this point, so the advice would be a
 * guess — the codes and correlation id are the actionable part.
 */
/**
 * The message for a response that is not Octen's to interpret, or null when
 * it is one.
 *
 * Octen's own failures come as an envelope — `{code, msg, request_id}` — and
 * handlers surface that verbatim before they get here. Two things are left.
 *
 * A non-2xx status with no Octen error code: an answer from something in
 * front of the API — a gateway, a proxy, a load balancer. Any non-2xx, not
 * only 4xx and 5xx: a redirect with no `Location` header is handed back as-is
 * rather than followed.
 *
 * A 2xx whose body is not an Octen envelope at all: a base URL pointed at the
 * wrong service, or something answering in the API's place.
 *
 * Both parse as JSON and both have no `code` to branch on, so read as an
 * envelope they have no error and no results, and the tool reports a search
 * that completed and found nothing. That is the one reading that hides an
 * outage or a routing mistake from the caller.
 *
 * An envelope is recognised by its `request_id`: the one field the reference
 * requires on every response, success and error alike. Not by `data` or
 * `code` — plenty of unrelated services return an object under `data` or a
 * numeric `code`, and accepting those would let exactly the response this
 * guards against through. And by nothing more than `request_id`, because
 * asking for more would refuse a genuine response for leaving out a field it
 * was allowed to leave out.
 *
 * Whatever the body said about itself is quoted, capped, because it is the
 * only clue to which hop answered.
 */
export function nonEnvelopeFailure(label: string, resp: Response, data: unknown, setting = "OCTEN_API_URL"): string | null {
  const ok = resp.status >= 200 && resp.status < 300;
  if (ok && isOctenEnvelope(data)) return null;

  const d = (typeof data === "object" && data !== null && !Array.isArray(data) ? data : {}) as Record<string, unknown>;
  const found = [d.msg, d.message, d.error]
    .find((v): v is string => typeof v === "string" && v.length > 0);
  const said = found ? ` — ${found.length > 200 ? `${found.slice(0, 200)}…` : found}` : "";
  if (ok) {
    return `${label}: HTTP ${resp.status}${said}, but the body is not an Octen response ` +
      `(it carries no \`request_id\`) — if \`${setting}\` is set, check where it points.`;
  }
  // A failing status can still come with a `request_id` and no error code to
  // pass on. The id is what lets someone trace the failure, so it is kept —
  // and the reason given is the one that is true of this response.
  return isOctenEnvelope(data)
    ? `${label}: HTTP ${resp.status}${said} request_id=${d.request_id} (the response carries no Octen error code)`
    : `${label}: HTTP ${resp.status}${said} (not an Octen error: the response carries no \`request_id\`)`;
}

/**
 * Whether a parsed body is Octen's: it carries a non-empty `request_id`.
 *
 * Exported because handlers need the same answer one step earlier. A nonzero
 * numeric `code` is Octen's error only on a response that is Octen's — plenty
 * of gateways answer `{"code": 502, "message": "Bad Gateway"}`, and read as
 * an envelope that is `code=502 msg=(no msg)`: the status is there by
 * coincidence, and the one sentence saying what happened is gone.
 */
export function isOctenEnvelope(data: unknown): boolean {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return false;
  const id = (data as Record<string, unknown>).request_id;
  return typeof id === "string" && id !== "";
}

/** AbortSignal.any is missing on Node 20.0–20.2, which `engines` (>=18.17) admits. */
function anySignal(signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
  const ac = new AbortController();
  for (const s of signals) {
    if (s.aborted) { ac.abort(s.reason); break; }
    s.addEventListener("abort", () => ac.abort(s.reason), { once: true });
  }
  return ac.signal;
}

export function bodyReadFailure(label: string, resp: Response, e: unknown): string {
  // No id in these messages, verified rather than assumed: the only id worth
  // putting in front of a user is one Octen can actually look up, and for a
  // body-read failure nothing qualifies (checked 2026-08-15 against the live
  // infrastructure). An id that support cannot find recreates the
  // mutual-unaccountability dead-end the 0.4.0 incident was about. The
  // client's correlation UUID stays in the OCTEN_MCP_DEBUG trace, where it
  // ties retry attempts together.
  const err = e as (Error & { cause?: { code?: string } }) | undefined;
  if (err?.name === "TimeoutError" || err?.name === "AbortError") {
    return `${label} timed out while reading the response body (HTTP ${resp.status})`;
  }
  const code = err?.cause?.code;
  if (code) {
    return `${label}: connection lost while reading the response body ` +
      `(HTTP ${resp.status}, code=${code})`;
  }
  return `${label} returned non-JSON (HTTP ${resp.status})`;
}

/**
 * Per-invocation context handed to tool handlers by the transport layer.
 *
 * Under stdio there is one user and the key lives in the environment, so this
 * is absent. Under the HTTP transport one process serves many keys, so the
 * credential must travel with the call — reading it from module state would
 * hand one tenant's key to another's request.
 */
export interface HandlerContext {
  apiKey?: string;
  /** Only used to word the missing-key error usefully for the caller's setup. */
  transport?: "stdio" | "http";
  /**
   * Client-identifying headers copied from the inbound request, for the API to
   * attribute a call to the end user rather than to this server.
   *
   * Travels per call for the same reason `apiKey` does: the HTTP transport
   * serves many callers from one process, so module state would attribute one
   * caller's request to another. Absent under stdio, which has no inbound
   * request to copy from.
   *
   * Not all of it comes from the caller: {@link PEER_HEADER},
   * {@link CLIENT_IP_HEADER} and `x-real-ip` are established here. The rest is
   * whatever the caller chose to send, and is a hint rather than evidence —
   * anything deciding access on it has to establish the address itself.
   */
  forward?: Record<string, string>;
  /** Aborts when the MCP client gives up on the call; the agent tools and extract pass it on. */
  signal?: AbortSignal;
  /** HTTP only: resolves when this request's response has closed. */
  responseSettled?: Promise<void>;
  /** HTTP only: ends this request's response; used when it has stalled. */
  closeResponse?: () => void;
  /** Set only when the client asked for progress (sent a progressToken). */
  sendProgress?: (progress: number, message: string) => Promise<void>;
  /** `json`: the search, extract and agent tools return the API's JSON response instead of Markdown; errors stay text. */
  output?: OutputFormat;
}

/**
 * Carries the address this process actually accepted the connection from.
 *
 * Every header in {@link FORWARDED_HEADERS} is whatever the caller chose to
 * send; they are trustworthy only where a front end rewrote them on the way in.
 * This one is observed here instead, so the two cases differ on the wire.
 *
 * That difference is only legible to a reader who already knows the request
 * came from this server, and no header can establish that — a direct caller can
 * set this one too. Whoever consumes these has to pin them to something the
 * caller cannot choose (the egress address, or a secret this server holds)
 * before reading any of them as more than telemetry.
 */
export const PEER_HEADER = "x-octen-mcp-peer";

/**
 * The end user's address as this server established it, under a name nothing
 * on the path rewrites.
 *
 * Read this one, not `x-forwarded-for` or the `x-azure-*` pair: whether those
 * arrive as written depends on what fronts `OCTEN_API_URL`, and a proxy that
 * rewrites them leaves the end user in the position every guide treats as
 * forged. Nothing recognises this name, so it arrives either way.
 */
export const CLIENT_IP_HEADER = "x-octen-client-ip";

/**
 * The Front Door whose headers this server believes, from
 * `OCTEN_MCP_FRONT_DOOR_ID`.
 *
 * Front Door stamps its own id on everything it forwards, so matching it is
 * what separates a request that came through our front door from one that
 * merely carries headers named like it. Unset means nothing qualifies: the
 * client address falls back to the peer, which costs accuracy behind a front
 * door and keeps a forged address out when there is none.
 *
 * This is a check on a value the origin should never have been reachable
 * without. It does not replace restricting the origin to Front Door at the
 * network edge, which is the control that makes the id hard to come by.
 */
const FRONT_DOOR_ID = process.env.OCTEN_MCP_FRONT_DOOR_ID?.trim();

/**
 * Read from `x-azure-socketip`, which Front Door fills from the TCP connection
 * it accepted and a caller therefore cannot choose. `x-azure-clientip` is the
 * header that looks right for this and is not: it reflects what the caller
 * claimed.
 *
 * Both are only worth reading once {@link FRONT_DOOR_ID} confirms a front door
 * wrote them; reached any other way they are as forgeable as anything else on
 * the request, so the answer is the peer this process accepted.
 */
function clientAddress(
  inbound: Record<string, string | string[] | undefined>,
  out: Record<string, string>,
  peer?: string,
): string | undefined {
  if (!FRONT_DOOR_ID) return peer;
  const raw = inbound["x-azure-fdid"];
  const claimed = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (claimed !== FRONT_DOOR_ID) return peer;
  const socket = out["x-azure-socketip"]?.split(",")[0]?.trim();
  return socket || peer;
}

/**
 * Inbound headers copied onto the outbound API call.
 *
 * An allowlist rather than a copy of everything: the outbound request already
 * carries this server's own credential, and blindly relaying whatever arrived
 * would forward a second one alongside it.
 *
 * `user-agent` identifies the end client. The address headers are here for
 * their log value only — a proxy in front of `OCTEN_API_URL` may rewrite
 * them, so {@link CLIENT_IP_HEADER} is the one to act on.
 *
 * `x-real-ip` is absent here yet still sent, because it is written rather than
 * relayed — see {@link forwardableHeaders}. No proxy manages that name, so a
 * relayed one would arrive exactly as the caller set it, under the header
 * nginx and Express read as the client's address by default.
 */
export const FORWARDED_HEADERS = [
  "user-agent",
  "x-azure-clientip",
  "x-azure-socketip",
  "x-forwarded-for",
] as const;

/** Longest value copied per header; a longer one is dropped rather than cut. */
const FORWARDED_VALUE_MAX = 512;

/**
 * Build the client-identifying headers for an outbound call.
 *
 * Two groups, and the difference between them is the whole point. The
 * {@link FORWARDED_HEADERS} are relayed as the caller sent them. Then
 * {@link PEER_HEADER}, {@link CLIENT_IP_HEADER} and `x-real-ip` are written
 * from `peer` and from the front door's account of the connection, so a caller
 * sending any of those three has its value dropped on the way in and replaced.
 *
 * Node gives a repeated header as an array; joining matches how a proxy writes
 * `x-forwarded-for` as one comma-separated list. An over-long value is dropped
 * instead of truncated, since half an address list is worse than none.
 */
export function forwardableHeaders(
  inbound: Record<string, string | string[] | undefined>,
  peer?: string,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of FORWARDED_HEADERS) {
    const raw = inbound[name];
    const value = Array.isArray(raw) ? raw.join(", ") : raw;
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > FORWARDED_VALUE_MAX) continue;
    out[name] = trimmed;
  }
  // Written after the loop, and deliberately absent from FORWARDED_HEADERS, so
  // a caller sending its own copy is dropped on the way in and overwritten here.
  if (peer) out[PEER_HEADER] = peer;
  const client = clientAddress(inbound, out, peer);
  if (client) {
    out[CLIENT_IP_HEADER] = client;
    // Filled from the address established here, the way a reverse proxy fills
    // it and the only reading that makes the name worth anything. Relaying the
    // caller's own would hand a chosen address to everything downstream that
    // reads the obvious header.
    out["x-real-ip"] = client;
  }
  return out;
}

/** The missing-key error, phrased for how this particular caller would fix it. */
export function missingKeyMessage(ctx?: HandlerContext): string {
  return ctx?.transport === "http"
    ? "No API key on this request. Send it in the `x-api-key` header (or " +
      "`Authorization: Bearer <key>`, or the `octenApiKey` query parameter). " +
      "Get a key at https://octen.ai."
    : "OCTEN_API_KEY env var is not set. Get a key at https://octen.ai " +
      "and add it to your MCP client config (see README).";
}

/**
 * Thrown by {@link requestJson}; `message` is already formatted for the LLM.
 * `uncertain` is set when a write failed after it may have reached the API.
 */
export class OctenHttpError extends Error {
  constructor(message: string, readonly uncertain = false) {
    super(message);
  }
}

export interface RequestJsonOptions extends Omit<PostJsonOptions, "body"> {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  retry: "read" | "write";
  /** Origin to call instead of OCTEN_API_URL (monitor calls use OCTEN_MONITOR_API_URL). */
  base?: string;
  /** Caller cancellation, merged with the deadline. */
  signal?: AbortSignal;
}

const API_BASE = process.env.OCTEN_API_URL ?? "https://api.octen.ai";

/**
 * POST JSON to the Octen API over the tuned dispatcher.
 *
 * Resolves with the raw `Response` (callers still read the envelope themselves,
 * since Octen returns `{code, msg}` bodies on error alongside non-2xx status).
 * Rejects with an {@link OctenHttpError} whose message names the failure code
 * and carries the correlation id.
 */
export function postJson(opts: PostJsonOptions): Promise<Response> {
  return requestJson({ ...opts, method: "POST", retry: "read" });
}

/** Call the Octen API with any method; `retry` decides which failures get one more attempt. */
export function requestJson(opts: RequestJsonOptions): Promise<Response> {
  // One trace context per logical call, retry included.
  return connectTrace.run({ attempts: 0, established: 0, startedAt: 0 }, () => requestJsonInner(opts));
}

function withQuery(path: string, query?: RequestJsonOptions["query"]): string {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) params.append(k, String(v));
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

async function requestJsonInner(opts: RequestJsonOptions): Promise<Response> {
  const { path: basePath, body, label, timeoutSec, defaultTimeoutSec, canRaiseTimeout = true, apiKey, forward } = opts;
  // Query values (name filters, cursors) stay out of the traces: only the base path is logged.
  const target = withQuery(basePath, opts.query);
  const path = basePath;
  const write = opts.retry === "write";
  const retryable = write ? RETRYABLE_WRITE_CODES : RETRYABLE_CODES;
  const effectiveTimeoutSec = timeoutSec ?? defaultTimeoutSec;
  // One correlation id for the whole logical call, retry included, so a support
  // ticket maps to every attempt in the server logs.
  const requestId = randomUUID();
  const payload = body === undefined ? undefined : JSON.stringify(body);

  let lastDetail = "";
  // ONE deadline for the whole call, created before the loop so the retry
  // draws down the same budget rather than starting a fresh one. Building it
  // per attempt would let a 30s timeout run for 60s — reintroducing, at a
  // higher threshold, the "tool call that never returns" this module exists to
  // prevent.
  // Tenths such as 16.1 do not scale to whole milliseconds, which this call rejects.
  const timeout = AbortSignal.timeout(Math.round(effectiveTimeoutSec * 1000));
  const deadline = opts.signal ? anySignal([timeout, opts.signal]) : timeout;
  const callStarted = Date.now();

  // Two attempts: the second exists for the keep-alive race, where the origin
  // closes an idle socket at the moment we dispatch on it.
  for (let attempt = 1; attempt <= 2; attempt++) {
    const started = Date.now();
    try {
      deadline.throwIfAborted();
      // The cast bridges a types-only gap: undici 6's bundled `Response` type
      // predates `bytes()`, which the runtime object has (verified on 6.28.0).
      // Keeping the global `Response` as this module's currency means callers
      // and `bodyReadFailure` need no undici types in their signatures.
      const resp = (await fetchImpl(`${opts.base ?? API_BASE}${target}`, {
        method: opts.method,
        headers: {
          // Spread first so a caller cannot overwrite anything below by sending
          // its own copy of that header: later keys win in an object literal.
          ...forward,
          ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
          "x-api-key": apiKey,
          "x-request-id": requestId,
          // Marks the call as arriving through this server rather than straight
          // from a customer's own code. Forwarding the caller's User-Agent is
          // what makes this necessary — the API can no longer tell the two
          // apart from that header alone.
          "x-octen-source": "mcp",
          "x-octen-mcp-version": MCP_VERSION,
          // Pinned to exactly what the packaged undici can decode. Left to a
          // default it varies by scheme (no `br` over plain http) and by
          // whichever undici is doing the fetching; an origin that honours an
          // encoding we cannot decode turns every response into garbage.
          "accept-encoding": "gzip, deflate, br",
        },
        body: payload,
        // A followed 307/308 would send the write a second time.
        redirect: write ? "manual" : undefined,
        signal: deadline,
        dispatcher,
      })) as unknown as Response;
      if (LOGGING) {
        const elapsed_ms = Date.now() - started;
        // Whether this call paid for a handshake is the difference between
        // "the service is slow" and "we threw the connection away".
        const socket = socketKind();
        logEvent("request",
          { path, attempt, status: resp.status, elapsed_ms, socket, request_id: requestId },
          `${path} attempt=${attempt} status=${resp.status} elapsed=${elapsed_ms}ms ` +
          `socket=${socket} request_id=${requestId}`);
      }
      return resp;
    } catch (e) {
      const elapsed = Date.now() - started;
      const err = e as Error;

      if (err.name === "TimeoutError" || err.name === "AbortError") {
        logEvent("request_timeout",
          { path, attempt, elapsed_ms: elapsed, socket: socketKind(), request_id: requestId },
          `${path} attempt=${attempt} TIMEOUT after ${elapsed}ms socket=${socketKind()} request_id=${requestId}`);
        throw new OctenHttpError(
          // No id here: nothing reached the server, so there is nothing the
          // other side could look up — and a client-generated id labelled
          // request_id reads like one they could.
          `${label} timed out after ${effectiveTimeoutSec}s` +
          // Deliberately not phrased as "the client default": for `extract` the
          // ceiling is derived from the caller's own per-URL `timeout`, so
          // calling it a default would be false. Raising `timeout` raises the
          // ceiling in both cases, which is the actionable part.
          // A value equal to the default counts as unset: form clients send the schema default.
          ((timeoutSec === undefined || timeoutSec === defaultTimeoutSec) && canRaiseTimeout
            ? " — pass `timeout` to raise this ceiling."
            : ""),
          write,
        );
      }

      const { code, detail } = describeError(e);
      lastDetail = detail;
      // `socket=` on the failure path too, not just on success: a reused
      // socket that fails is a stale keep-alive connection, a new one that
      // fails is the network refusing us. Same error code, different owner.
      logEvent("request_failed",
        { path, attempt, elapsed_ms: elapsed, socket: socketKind(), code, detail, request_id: requestId },
        `${path} attempt=${attempt} FAILED after ${elapsed}ms socket=${socketKind()} ${detail} request_id=${requestId}`);

      if (attempt === 1 && retryable.has(code)) {
        // Only retry if the shared deadline can still accommodate one. Sleeping
        // into an already-expired budget would abort the second attempt
        // instantly and report a generic timeout in place of the specific
        // network diagnosis we already have — strictly worse information about
        // the same failure. `timeout` may be as low as 1s.
        const remaining = effectiveTimeoutSec * 1000 - (Date.now() - callStarted);
        if (remaining > RETRY_BACKOFF_MS + MIN_RETRY_BUDGET_MS) {
          await new Promise((r) => setTimeout(r, RETRY_BACKOFF_MS));
          continue;
        }
        logEvent("retry_skipped", { path, remaining_ms: remaining, request_id: requestId },
          `${path} not retrying: only ${remaining}ms of budget left request_id=${requestId}`);
      }

      throw new OctenHttpError(
        `Network error calling ${label}: ${detail}` +
        (code === "UND_ERR_CONNECT_TIMEOUT" || code === "ECONNREFUSED"
          ? proxyConfigured
            ? ` — a proxy is configured in the environment and was used; check it allows ${new URL(opts.base ?? API_BASE).host}.`
            : " — could not establish a connection. If this machine requires an HTTP proxy, set HTTPS_PROXY."
          : ""),
        write && !RETRYABLE_PRE_SEND.includes(code),
      );
    }
  }

  /* c8 ignore next */
  throw new OctenHttpError(`Network error calling ${label}: ${lastDetail}`);
}
