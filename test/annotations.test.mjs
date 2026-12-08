/**
 * Every advertised tool must carry explicit MCP tool annotations.
 *
 * Plugin-directory review requires explicit `readOnlyHint` / `openWorldHint` /
 * `destructiveHint` values on every MCP tool, and tool scanners surface
 * missing annotation metadata as findings. Every Octen tool is a read-only
 * query against the open web: it fetches and never mutates external state.
 */
import test from "node:test";
import assert from "node:assert/strict";

// The tool modules read OCTEN_API_KEY at import time — set it before importing.
process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";

const { searchTool, broadSearchTool } = await import("../dist/search.js");
const { newsSearchTool } = await import("../dist/newsSearch.js");
const { businessSearchTool } = await import("../dist/businessSearch.js");
const { placeSearchTool } = await import("../dist/placeSearch.js");
const { pulseSearchTool } = await import("../dist/pulseSearch.js");
const { premierSearchTool } = await import("../dist/premierSearch.js");
const { extractTool } = await import("../dist/extract.js");
const { imageSearchTool } = await import("../dist/imageSearch.js");
const { designSearchTool } = await import("../dist/designSearch.js");
const { videoSearchTool } = await import("../dist/videoSearch.js");
const { ToolSchema } = await import("@modelcontextprotocol/sdk/types.js");

const tools = [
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

test("the annotation roster covers every advertised tool", () => {
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ["broad_search", "business_search", "design_search", "extract", "image_search", "news_search", "place_search", "premier_search", "pulse_search", "search", "video_search"],
  );
});

for (const tool of tools) {
  test(`${tool.name} declares read-only, open-world, non-destructive annotations`, () => {
    assert.ok(tool.annotations, `${tool.name} must declare annotations`);
    assert.equal(tool.annotations.readOnlyHint, true, `${tool.name} readOnlyHint`);
    assert.equal(tool.annotations.openWorldHint, true, `${tool.name} openWorldHint`);
    assert.equal(tool.annotations.destructiveHint, false, `${tool.name} destructiveHint`);
    // The shape must be valid per the MCP spec, not just truthy.
    ToolSchema.parse(tool);
  });

  // Connector-directory reviews require a human-readable title on every tool.
  // Set it both top-level (MCP 2025-06-18 BaseMetadata) and in annotations
  // (the classic location) so every client generation can read it.
  test(`${tool.name} declares a human-readable title in both locations`, () => {
    assert.equal(typeof tool.title, "string", `${tool.name} top-level title`);
    assert.ok(tool.title.trim().length > 0, `${tool.name} title must be non-empty`);
    assert.equal(tool.annotations.title, tool.title,
      `${tool.name} annotations.title must match the top-level title`);
  });
}

// Monitor tools: the table in the design (verified against the OpenAI Apps SDK
// annotation definitions). Writes are not read-only; update and delete are destructive.
const monitorRead = await import("../dist/monitorTools.js");
const monitorWrite = await import("../dist/monitorWrite.js");
const { KNOWN_TOOL_NAMES } = await import("../dist/server.js");
const agentModule = await import("../dist/searchAgent.js");

const MONITOR_TABLE = {
  monitor_preview: [true, false, true, false],
  monitor_create: [false, false, false, true],
  monitor_list: [true, false, true, false],
  monitor_get: [true, false, true, false],
  monitor_update: [false, true, false, true],
  monitor_delete: [false, true, true, false],
  monitor_trigger: [false, false, false, true],
  monitor_runs: [true, false, true, false],
  monitor_run: [true, false, true, false],
  monitor_events: [true, false, true, false],
};
const monitorTools = [
  ...[monitorRead.monitorListTool, monitorRead.monitorGetTool, monitorRead.monitorRunsTool, monitorRead.monitorRunTool, monitorRead.monitorEventsTool],
  ...[monitorWrite.monitorPreviewTool, monitorWrite.monitorCreateTool, monitorWrite.monitorUpdateTool, monitorWrite.monitorDeleteTool, monitorWrite.monitorTriggerTool],
];

const agentTools = [agentModule.searchAgentTool, agentModule.searchAgentResultTool];

test("the server's roster is the 11 search tools, the 10 monitor tools and the 2 agent tools", () => {
  assert.deepEqual([...KNOWN_TOOL_NAMES].sort(), [...tools, ...monitorTools, ...agentTools].map((t) => t.name).sort());
});

for (const tool of monitorTools) {
  test(`${tool.name} annotations match the design table`, () => {
    const [readOnlyHint, destructiveHint, idempotentHint, openWorldHint] = MONITOR_TABLE[tool.name];
    const a = tool.annotations;
    assert.deepEqual(
      { readOnlyHint: a.readOnlyHint, destructiveHint: a.destructiveHint, idempotentHint: a.idempotentHint, openWorldHint: a.openWorldHint },
      { readOnlyHint, destructiveHint, idempotentHint, openWorldHint },
    );
    assert.equal(a.title, tool.title);
    ToolSchema.parse(tool);
  });
}

// [readOnlyHint, destructiveHint, idempotentHint, openWorldHint]. search_agent is a billed query like the
// search tools and changes nothing the user owns, so it stays read-only; a resubmission bills again.
const AGENT_TABLE = {
  search_agent: [true, false, false, true],
  search_agent_result: [true, false, true, true],
};
for (const tool of agentTools) {
  test(`${tool.name} annotations match the design table`, () => {
    const [readOnlyHint, destructiveHint, idempotentHint, openWorldHint] = AGENT_TABLE[tool.name];
    const a = tool.annotations;
    assert.deepEqual(
      { readOnlyHint: a.readOnlyHint, destructiveHint: a.destructiveHint, idempotentHint: a.idempotentHint, openWorldHint: a.openWorldHint },
      { readOnlyHint, destructiveHint, idempotentHint, openWorldHint },
    );
    assert.equal(a.title, tool.title);
    ToolSchema.parse(tool);
  });
}
