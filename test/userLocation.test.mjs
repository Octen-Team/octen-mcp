/**
 * `user_location` on search, premier_search, broad_search and image_search.
 *
 * The API accepts it on /search, /search-premier, /broad-search (inside
 * `search_options`) and /image-search (checked against production on
 * 2026-12-17); the shape is the one /place-search documents.
 */
import test from "node:test";
import assert from "node:assert/strict";

process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";

const { searchTool, broadSearchTool, handleSearch, handleBroadSearch } = await import("../dist/search.js");
const { premierSearchTool, handlePremierSearch } = await import("../dist/premierSearch.js");
const { imageSearchTool, handleImageSearch } = await import("../dist/imageSearch.js");
const { newsSearchTool } = await import("../dist/newsSearch.js");
const { businessSearchTool } = await import("../dist/businessSearch.js");
const { pulseSearchTool } = await import("../dist/pulseSearch.js");
const { videoSearchTool } = await import("../dist/videoSearch.js");
const { designSearchTool } = await import("../dist/designSearch.js");
const { placeSearchTool } = await import("../dist/placeSearch.js");
const { validateArgs } = await import("../dist/validate.js");
const { _setFetchForTests } = await import("../dist/http.js");

const LOC = { type: "approximate", city: "San Francisco", region: "California", country: "US", timezone: "America/Los_Angeles" };
const TOOLS = [searchTool, premierSearchTool, broadSearchTool, imageSearchTool];

function captureFetch(responseData = { code: 0, data: { results: [] } }) {
  const captured = {};
  _setFetchForTests(async (url, init) => {
    captured.url = String(url);
    captured.body = JSON.parse(init.body);
    return { status: 200, json: async () => responseData };
  });
  return captured;
}

test("user_location: the four tools advertise it with the /place-search shape", () => {
  const place = placeSearchTool.inputSchema.properties.user_location;
  for (const tool of TOOLS) {
    const prop = tool.inputSchema.properties.user_location;
    assert.ok(prop, `${tool.name} does not advertise user_location`);
    assert.equal(prop.type, "object");
    assert.deepEqual(Object.keys(prop.properties).sort(), Object.keys(place.properties).sort(), tool.name);
    assert.deepEqual(prop.properties.type.enum, ["approximate"], tool.name);
    for (const k of ["city", "region", "country", "timezone"]) {
      assert.equal(prop.properties[k].type, "string", `${tool.name}.user_location.${k}`);
    }
  }
});

test("user_location: the schema gate accepts a full location and refuses an unknown key or type", () => {
  for (const tool of TOOLS) {
    const base = { query: "coffee" };
    assert.equal(validateArgs(tool.inputSchema, { ...base, user_location: LOC }), null, tool.name);
    assert.match(validateArgs(tool.inputSchema, { ...base, user_location: { zip: "94103" } }) ?? "",
      /zip/, `${tool.name} accepted an undeclared key`);
    assert.match(validateArgs(tool.inputSchema, { ...base, user_location: { type: "exact" } }) ?? "",
      /user_location\.type/, `${tool.name} accepted type=exact`);
  }
});

test("user_location: tools whose endpoints do not take it stay without it", () => {
  const nested = (t) => t.inputSchema.properties.web_search?.properties ?? {};
  for (const tool of [newsSearchTool, businessSearchTool, pulseSearchTool, videoSearchTool, designSearchTool]) {
    assert.equal("user_location" in tool.inputSchema.properties, false, `${tool.name} advertises user_location`);
    assert.equal("user_location" in nested(tool), false, `${tool.name}.web_search advertises user_location`);
  }
});

test("search: user_location lands top-level in the /search body, unchanged", async () => {
  const captured = captureFetch();
  await handleSearch({ query: "coffee", user_location: LOC });
  assert.ok(captured.url.endsWith("/search"), captured.url);
  assert.deepEqual(captured.body.user_location, LOC);
});

test("premier_search: user_location lands top-level in the /search-premier body", async () => {
  const captured = captureFetch();
  await handlePremierSearch({ query: "coffee", user_location: { country: "JP" } });
  assert.ok(captured.url.endsWith("/search-premier"), captured.url);
  assert.deepEqual(captured.body.user_location, { country: "JP" });
});

test("broad_search: user_location nests under search_options, never top-level", async () => {
  const captured = captureFetch({ code: 0, data: { search_results: [], queries: [] } });
  await handleBroadSearch({ query: "coffee", user_location: LOC, max_queries: 2 });
  assert.equal("user_location" in captured.body, false);
  assert.deepEqual(captured.body.search_options.user_location, LOC);
});

test("image_search: user_location lands top-level in the /image-search body, beside inputs", async () => {
  const captured = captureFetch();
  await handleImageSearch({ query: "coffee", user_location: LOC });
  assert.ok(captured.url.endsWith("/image-search"), captured.url);
  assert.deepEqual(captured.body.user_location, LOC);
  assert.deepEqual(captured.body.inputs, [{ type: "text", data: "coffee" }]);
});

test("user_location: absent from every body when unset", async () => {
  for (const [handler, args, where] of [
    [handleSearch, { query: "coffee" }, (b) => b],
    [handlePremierSearch, { query: "coffee" }, (b) => b],
    [handleImageSearch, { query: "coffee" }, (b) => b],
    [handleBroadSearch, { query: "coffee", count: 2 }, (b) => b.search_options ?? {}],
  ]) {
    const captured = captureFetch({ code: 0, data: { results: [], search_results: [], queries: [] } });
    await handler(args);
    assert.equal("user_location" in captured.body, false, handler.name);
    assert.equal("user_location" in where(captured.body), false, handler.name);
  }
});
