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

/** Run one call and return the deadline (ms) it armed and whether that signal reached fetch. */
async function armedDeadline(handle, args) {
  const armed = [];
  const original = AbortSignal.timeout;
  AbortSignal.timeout = (ms) => {
    const signal = original.call(AbortSignal, ms);
    armed.push({ ms, signal });
    return signal;
  };
  let sent;
  _setFetchForTests(async (_url, init) => {
    sent = init.signal;
    return { status: 200, headers: new Headers(), json: async () => ({ code: 0, data: { results: [] } }) };
  });
  try {
    await handle(args);
  } finally {
    AbortSignal.timeout = original;
  }
  assert.equal(armed.length, 1, "expected exactly one deadline");
  return { ms: armed[0].ms, reachedFetch: sent === armed[0].signal };
}

for (const [tool, handle] of HANDLERS) {
  const seconds = tool.inputSchema.properties.timeout.default;

  test(`${tool.name}: an omitted timeout arms the declared default`, async () => {
    const { ms, reachedFetch } = await armedDeadline(handle, { query: "hi" });
    assert.equal(ms, seconds * 1000);
    assert.ok(reachedFetch, "the armed deadline is not the signal fetch received");
  });

  test(`${tool.name}: a timeout pre-filled from the schema arms the same deadline`, async () => {
    const { ms, reachedFetch } = await armedDeadline(handle, { query: "hi", timeout: seconds });
    assert.equal(ms, seconds * 1000);
    assert.ok(reachedFetch, "the armed deadline is not the signal fetch received");
  });
}
