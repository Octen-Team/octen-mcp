/**
 * Cost estimates for previews. Prices: docs.octen.ai/overview/pricing, Monitor
 * table (checked 2026-12-02); test/monitorPricing.test.mjs pins them.
 */

export const PRICE_PER_1K_RUNS = { topic: 2, page: 3 } as const;

const RULES = "Runs are billed even when nothing changes; skipped and failed runs are free.";
const MINUTES_PER_30_DAYS = 30 * 24 * 60;

// Documented interval ranges per unit (Create Monitor API).
const RANGES = { m: [5, 59], h: [1, 100], d: [1, 30] } as const;
export const INTERVAL_RANGES = "5m-59m, 1h-100h or 1d-30d";

function intervalMinutes(interval: string): number | null {
  const m = /^(\d+)(m|h|d)$/.exec(interval.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const [lo, hi] = RANGES[m[2] as "m" | "h" | "d"];
  return n >= lo && n <= hi ? n * { m: 1, h: 60, d: 1440 }[m[2] as "m" | "h" | "d"] : null;
}

/** An error message for a schedule the API documents as invalid, else null. */
export function scheduleProblem(schedule?: { interval?: string; cron?: string }): string | null {
  const i = schedule?.interval;
  if (i !== undefined && schedule?.cron !== undefined) return "Invalid schedule: give interval or cron, not both.";
  return i !== undefined && intervalMinutes(i) === null
    ? `Unsupported schedule.interval "${i}": use ${INTERVAL_RANGES}, or a cron expression.` : null;
}

const dollars = (v: number) => `$${v < 0.01 ? v.toFixed(3) : v.toFixed(2)}`;

export function estimateCost(p: { type: "topic" | "page"; urls?: number; schedule?: { interval?: string; cron?: string } }): string {
  const units = p.type === "page" ? Math.max(1, p.urls ?? 1) : 1;
  const perRun = (PRICE_PER_1K_RUNS[p.type] / 1000) * units;
  const unit = p.type === "page"
    ? `page: $3 per 1,000 runs per URL, ${units} URL(s)`
    : "topic: $2 per 1,000 runs";
  const run = `$${perRun.toFixed(3)}`;
  if (p.schedule?.cron) {
    return `Estimated cost: ${run} per run (${unit}); how many runs depends on the cron expression, and the API refuses one whose runs are not at least 5 minutes apart. ${RULES}`;
  }
  const interval = p.schedule?.interval;
  const minutes = intervalMinutes(interval ?? "1h");
  if (minutes === null) return `Estimated cost: ${run} per run (${unit}). ${RULES}`;
  const runs = Math.floor(MINUTES_PER_30_DAYS / minutes);
  const lead = interval ? `every ${interval}` : "every 1h (the default when no schedule is given)";
  return `Estimated cost: ${lead} is about ${runs} runs per 30 days, about ${dollars(runs * perRun)} ` +
    `(${unit}). ${RULES}`;
}
