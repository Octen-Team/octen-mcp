/**
 * Form-based MCP clients build an input per schema property and pre-fill it
 * from `default`; without one, a number input starts at 0 and that 0 is sent,
 * which `timeout` (minimum 1) rejects. Each tool's `timeout` therefore declares
 * the default the handler already applies when the argument is absent.
 */
import test from "node:test";
import assert from "node:assert/strict";

process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";

const { searchTool, broadSearchTool, handleSearch, handleBroadSearch } = await import("../dist/search.js");
const { newsSearchTool, handleNewsSearch } = await import("../dist/newsSearch.js");
const { businessSearchTool, handleBusinessSearch } = await import("../dist/businessSearch.js");
const { placeSearchTool, handlePlaceSearch } = await import("../dist/placeSearch.js");
const { pulseSearchTool, handlePulseSearch } = await import("../dist/pulseSearch.js");
const { premierSearchTool, handlePremierSearch } = await import("../dist/premierSearch.js");
const { designSearchTool, handleDesignSearch } = await import("../dist/designSearch.js");
const { extractTool } = await import("../dist/extract.js");
const { imageSearchTool, handleImageSearch } = await import("../dist/imageSearch.js");
const { videoSearchTool, handleVideoSearch } = await import("../dist/videoSearch.js");
const { validateArgs } = await import("../dist/validate.js");
const { _setFetchForTests } = await import("../dist/http.js");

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

// The schema default must be the deadline the handler really applies when
// `timeout` is absent; premier, news and business borrow search's property but
// keep their own constants, so only the observed deadline ties the two together.
const HANDLERS = [
  [searchTool, handleSearch],
  [premierSearchTool, handlePremierSearch],
  [pulseSearchTool, handlePulseSearch],
  [newsSearchTool, handleNewsSearch],
  [imageSearchTool, handleImageSearch],
  [videoSearchTool, handleVideoSearch],
  [placeSearchTool, handlePlaceSearch],
  [businessSearchTool, handleBusinessSearch],
  [designSearchTool, handleDesignSearch],
  [broadSearchTool, handleBroadSearch],
];

for (const [tool, handle] of HANDLERS) {
  test(`${tool.name}: an omitted timeout runs with the declared default`, async () => {
    _setFetchForTests(async () => {
      throw Object.assign(new Error("The operation was aborted"), { name: "TimeoutError" });
    });
    const out = await handle({ query: "hi" });
    const text = out.content.map((c) => c.text).join("\n");
    const m = /timed out after (\d+(?:\.\d+)?)s/.exec(text);
    assert.ok(m, `no timeout message: ${text}`);
    assert.equal(Number(m[1]), tool.inputSchema.properties.timeout.default);
  });
}
