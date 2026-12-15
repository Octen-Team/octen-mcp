/**
 * One extract call with `include_html` at a time per HTTP process: a response can carry 50 MiB of HTML,
 * and the SDK serializes it after the handler returns, so the slot is held until the response closes.
 * Module state on purpose: the HTTP entry builds a fresh server per request.
 */

export const HTML_BUSY_MESSAGE =
  "Another extract call with include_html is in progress on this server. Retry in a few seconds.";

const DEFAULT_TIMING = { queueWaitMs: 20_000, progressEveryMs: 5_000, settleFallbackMs: 240_000 };
let timing = { ...DEFAULT_TIMING };

/** Test seam: shorten the waits. No argument restores the defaults. */
export function _setHtmlGateTimingForTests(t?: typeof DEFAULT_TIMING): void {
  timing = t ? { ...t } : { ...DEFAULT_TIMING };
}

let busy = false;
const waiters: Array<() => void> = [];

/** Test seam: whether the slot is held, and how many calls wait for it. */
export function _htmlGateStateForTests(): { busy: boolean; waiting: number } {
  return { busy, waiting: waiters.length };
}

function handOn(): void {
  const next = waiters.shift();
  if (next) next();
  else busy = false;
}

/** A release that works once; later calls do nothing, so a late close cannot free a slot someone else holds. */
function releaser(): () => void {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    handOn();
  };
}

export type Slot = { ok: true; release: () => void } | { ok: false; reason: "aborted" | "timeout" };

/** Wait for the slot, in arrival order. `onWaiting` gets a rising count and the seconds waited, every few seconds. */
export function acquireHtmlSlot(signal?: AbortSignal, onWaiting?: (count: number, waitedSec: number) => void): Promise<Slot> {
  if (signal?.aborted) return Promise.resolve({ ok: false, reason: "aborted" });
  if (!busy) {
    busy = true;
    return Promise.resolve({ ok: true, release: releaser() });
  }
  return new Promise((resolve) => {
    const started = Date.now();
    const grant = () => {
      cleanup();
      // Aborts unqueue synchronously, so this is a guard, not an expected path.
      if (signal?.aborted) {
        resolve({ ok: false, reason: "aborted" });
        handOn();
        return;
      }
      resolve({ ok: true, release: releaser() });
    };
    const leave = (reason: "aborted" | "timeout") => {
      cleanup();
      const i = waiters.indexOf(grant);
      if (i >= 0) waiters.splice(i, 1);
      resolve({ ok: false, reason });
    };
    const onAbort = () => leave("aborted");
    const timer = setTimeout(() => leave("timeout"), timing.queueWaitMs);
    let count = 0;
    const ticker = onWaiting
      ? setInterval(() => onWaiting(++count, Math.round((Date.now() - started) / 1000)), timing.progressEveryMs)
      : undefined;
    function cleanup() {
      clearTimeout(timer);
      if (ticker) clearInterval(ticker);
      signal?.removeEventListener("abort", onAbort);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    waiters.push(grant);
  });
}

/** Release when the response closes; after a fallback delay, close a stalled response and release. */
export function releaseWhenSettled(release: () => void, settled?: Promise<void>, close?: () => void): void {
  if (!settled) {
    release();
    return;
  }
  const fallback = setTimeout(() => {
    close?.();
    release();
  }, timing.settleFallbackMs);
  fallback.unref?.();
  void settled.then(() => {
    clearTimeout(fallback);
    release();
  });
}
