/**
 * Findings from the review of 37329f6. Event shape: test/fixtures/monitors/list_events.json
 * (delivered without notified); cron cadence: Create Monitor docs (runs at least 5 minutes apart).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";
const { _setFetchForTests } = await import("../dist/http.js");
const r = await import("../dist/monitorTools.js");
const { estimateCost } = await import("../dist/monitorPricing.js");

const ctx = { apiKey: "k", transport: "http" };
const textOf = (out) => out.content.map((c) => c.text).join("\n");
test.afterEach(() => _setFetchForTests());

test("events show delivery status even without notified (production event shape)", async () => {
  const body = JSON.parse(readFileSync(new URL("./fixtures/monitors/list_events.json", import.meta.url), "utf8"));
  _setFetchForTests(async () => new Response(JSON.stringify(body)));
  const text = textOf(await r.handleMonitorEvents({ id: "mon_1" }, ctx));
  assert.match(text, /delivered: no/);
  assert.doesNotMatch(text, /event: /);
});

test("a cron cost estimate says the API refuses runs closer than 5 minutes apart", () => {
  assert.match(estimateCost({ type: "topic", schedule: { cron: "* * * * *" } }), /at least 5 minutes apart/);
});
