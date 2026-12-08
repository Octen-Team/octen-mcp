/**
 * Every listed tool's definition rides along in each conversation, so the
 * monitor tools get a size budget: half the existing tools' average per tool.
 */
import test from "node:test";
import assert from "node:assert/strict";

const r = await import("../dist/monitorTools.js");
const w = await import("../dist/monitorWrite.js");

const BUDGET = 23_500;
const tools = [
  r.monitorListTool, r.monitorGetTool, r.monitorRunsTool, r.monitorRunTool, r.monitorEventsTool,
  w.monitorPreviewTool, w.monitorCreateTool, w.monitorUpdateTool, w.monitorDeleteTool, w.monitorTriggerTool,
];

test(`the 10 monitor tool definitions together stay within ${BUDGET} characters`, () => {
  const sizes = tools.map((t) => [t.name, JSON.stringify(t).length]);
  const total = sizes.reduce((n, [, s]) => n + s, 0);
  console.log(`monitor tool definitions: ${total} characters`, Object.fromEntries(sizes));
  assert.ok(total <= BUDGET, `${total} > ${BUDGET}`);
});

const agent = await import("../dist/searchAgent.js");
const AGENT_BUDGET = 4_700; // the monitor tools' 2,350 per tool, for two tools

test(`the 2 agent tool definitions together stay within ${AGENT_BUDGET} characters`, () => {
  const sizes = [agent.searchAgentTool, agent.searchAgentResultTool].map((t) => [t.name, JSON.stringify(t).length]);
  const total = sizes.reduce((n, [, s]) => n + s, 0);
  console.log(`agent tool definitions: ${total} characters`, Object.fromEntries(sizes));
  assert.ok(total <= AGENT_BUDGET, `${total} > ${AGENT_BUDGET}`);
});
