/**
 * place_search's `places.mode` and `places.sort` (API reference of 2026-12-22).
 * `distance` needs a point; the API answers a call without one with a 400.
 */
import test from "node:test";
import assert from "node:assert/strict";

process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";

const { placeSearchTool, handlePlaceSearch } = await import("../dist/placeSearch.js");
const { _setFetchForTests } = await import("../dist/http.js");
const { validateArgs } = await import("../dist/validate.js");

/** Stub fetch that records each request body. */
function captureBodies() {
  const bodies = [];
  _setFetchForTests(async (_url, init) => {
    bodies.push(JSON.parse(init.body));
    return { status: 200, headers: new Headers(), json: async () => ({ code: 0, data: { places: [], results: [] } }) };
  });
  return bodies;
}

const textOf = (r) => r.content.map((c) => c.text).join("\n");
const NEEDS_POINT =
  '`places.sort` "distance" needs `latitude` and `longitude` — it measures from that point. Pass both, or omit `sort`.';

test("mode and sort reach the API inside places, and only when given", async () => {
  for (const places of [{ mode: "lite" }, { mode: "standard", sort: "relevance", count: 3 }, { count: 3 }]) {
    assert.equal(validateArgs(placeSearchTool.inputSchema, { query: "q", places }), null);
    const bodies = captureBodies();
    await handlePlaceSearch({ query: "q", places });
    assert.deepEqual(bodies, [{ query: "q", places }]);
  }
});

test("neither declares a default: some clients fill one in themselves", () => {
  const { mode, sort } = placeSearchTool.inputSchema.properties.places.properties;
  assert.equal(mode.default, undefined);
  assert.equal(sort.default, undefined);
});

test("the schema refuses values the API reference does not list", () => {
  for (const [places, field] of [[{ mode: "fast" }, "mode"], [{ sort: "nearest" }, "sort"], [{ sort: "Distance" }, "sort"], [{ sort: null }, "sort"]]) {
    assert.match(validateArgs(placeSearchTool.inputSchema, { query: "q", places }) ?? "", new RegExp(`places\\.${field}`), JSON.stringify(places));
  }
});

test("sort by distance without a point is refused before the call", async () => {
  for (const extra of [{}, { user_location: { city: "San Francisco", country: "US" } }]) {
    const bodies = captureBodies();
    const out = await handlePlaceSearch({ query: "q", places: { sort: "distance" }, ...extra });
    assert.equal(out.isError, true, JSON.stringify(extra));
    assert.equal(textOf(out), NEEDS_POINT);
    assert.equal(bodies.length, 0, "nothing should reach the API");
  }
});

test("a point is one at any coordinates, 0, 0 included", async () => {
  for (const point of [{ latitude: 0, longitude: 0 }, { latitude: 37.788, longitude: -122.4075 }]) {
    const bodies = captureBodies();
    await handlePlaceSearch({ query: "q", places: { sort: "distance" }, ...point });
    assert.deepEqual(bodies, [{ query: "q", places: { sort: "distance" }, ...point }]);
  }
});

test("half a point and a radius without one keep their own messages", async () => {
  for (const [extra, want] of [
    [{ latitude: 1 }, "`latitude` was given without `longitude` — a point needs both."],
    [{ longitude: 1 }, "`longitude` was given without `latitude` — a point needs both."],
    [{ radius: 500 }, "`radius` needs `latitude` and `longitude` — it measures from that point."],
  ]) {
    const bodies = captureBodies();
    const out = await handlePlaceSearch({ query: "q", places: { sort: "distance" }, ...extra });
    assert.equal(textOf(out), want, JSON.stringify(extra));
    assert.equal(bodies.length, 0, JSON.stringify(extra));
  }
});
