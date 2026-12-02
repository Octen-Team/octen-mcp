/**
 * Cost estimates shown in previews. Prices: docs.octen.ai/overview/pricing,
 * Monitor table (checked 2026-12-02): topic $2 / 1k runs, page $3 / 1k runs per URL.
 */
import test from "node:test";
import assert from "node:assert/strict";

const { PRICE_PER_1K_RUNS, estimateCost } = await import("../dist/monitorPricing.js");

test("prices match the published pricing page", () => {
  assert.deepEqual({ ...PRICE_PER_1K_RUNS }, { topic: 2, page: 3 });
});

test("a daily topic monitor: 30 runs in 30 days, $0.06, and the billing rules", () => {
  const text = estimateCost({ type: "topic", schedule: { interval: "1d" } });
  assert.match(text, /30 runs/);
  assert.match(text, /\$0\.06/);
  assert.match(text, /billed even when nothing changes/);
  assert.match(text, /skipped and failed runs are free/i);
});

test("an hourly page monitor on 3 URLs: 720 runs, $6.48", () => {
  const text = estimateCost({ type: "page", urls: 3, schedule: { interval: "1h" } });
  assert.match(text, /720 runs/);
  assert.match(text, /\$6\.48/);
});

test("a cron schedule gives the cost per run", () => {
  assert.match(estimateCost({ type: "topic", schedule: { cron: "0 9 * * 1" } }), /\$0\.002 per run/);
});

test("no schedule is costed at the 1h default and says so", () => {
  const text = estimateCost({ type: "topic" });
  assert.match(text, /1h/);
  assert.match(text, /default/);
  assert.match(text, /720 runs/);
});
