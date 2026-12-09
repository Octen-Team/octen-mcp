/**
 * Form-based MCP clients build an input per schema property and pre-fill it
 * from `default`; without one, a number input starts at 0 and that 0 is sent,
 * which `timeout` (minimum 1) rejects. Each tool's `timeout` therefore declares
 * the default the handler already applies when the argument is absent.
 */
import test from "node:test";
import assert from "node:assert/strict";

const { searchTool, broadSearchTool } = await import("../dist/search.js");
const { newsSearchTool } = await import("../dist/newsSearch.js");
const { businessSearchTool } = await import("../dist/businessSearch.js");
const { placeSearchTool } = await import("../dist/placeSearch.js");
const { pulseSearchTool } = await import("../dist/pulseSearch.js");
const { premierSearchTool } = await import("../dist/premierSearch.js");
const { designSearchTool } = await import("../dist/designSearch.js");
const { extractTool } = await import("../dist/extract.js");
const { imageSearchTool } = await import("../dist/imageSearch.js");
const { videoSearchTool } = await import("../dist/videoSearch.js");
const { validateArgs } = await import("../dist/validate.js");

// Expected values are the handlers' own fallbacks (the *_TIMEOUT_SEC constants).
const EXPECTED = [
  [searchTool, 30],
  [premierSearchTool, 30],
  [pulseSearchTool, 30],
  [newsSearchTool, 30],
  [imageSearchTool, 30],
  [videoSearchTool, 30],
  [placeSearchTool, 30],
  [businessSearchTool, 30],
  [designSearchTool, 30],
  [broadSearchTool, 120],
  [extractTool, 30],
];

for (const [tool, seconds] of EXPECTED) {
  test(`${tool.name}: timeout declares default ${seconds}`, () => {
    const t = tool.inputSchema.properties.timeout;
    assert.equal(t.default, seconds);
    assert.ok(t.default >= t.minimum && t.default <= t.maximum, "default outside its own limits");
    assert.equal(validateArgs(t, t.default), null);
  });

  test(`${tool.name}: timeout description agrees with its default`, () => {
    const m = /Defaults to (\d+)s/.exec(tool.inputSchema.properties.timeout.description);
    if (m) assert.equal(Number(m[1]), seconds);
  });
}
