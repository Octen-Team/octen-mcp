/**
 * LIVE: extract's `include_brand` and `include_html.type`, and place_search's
 * `places.sort` and `places.mode`, against the production API. Eight billed
 * calls, about $0.02. Runs only with OCTEN_LIVE_BRAND_PLACE=1 and OCTEN_API_KEY
 * set; OCTEN_LIVE_MCP_URL tests that server instead of the built one.
 * Run: npm run build && OCTEN_LIVE_BRAND_PLACE=1 OCTEN_API_KEY=... node test/live/extractBrandPlace.live.mjs
 */
import { startHttp } from "../helpers.mjs";

const KEY = process.env.OCTEN_API_KEY;
if (process.env.OCTEN_LIVE_BRAND_PLACE !== "1" || !KEY) {
  console.log("skipped: set OCTEN_LIVE_BRAND_PLACE=1 and OCTEN_API_KEY");
  process.exit(0);
}
const SITE = "https://octen.ai";
const PLAIN_TEXT = "https://www.rfc-editor.org/rfc/rfc2606.txt";
const POINT = { latitude: 47.6062, longitude: -122.3321 };
let failures = 0;

function check(label, cond, detail = "") {
  console.log(`${cond ? "ok  " : "FAIL"} ${label}${cond ? "" : `\n     ${String(detail).slice(0, 800)}`}`);
  if (!cond) failures++;
}

async function rpc(method, params, output) {
  const target = new URL(url);
  if (output) target.searchParams.set("output", output);
  const res = await fetch(target, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "x-api-key": KEY },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  const data = text.split("\n").filter((l) => l.startsWith("data: ")).pop();
  return (data ? JSON.parse(data.slice(6)) : JSON.parse(text)).result;
}

async function call(name, args, output) {
  const result = await rpc("tools/call", { name, arguments: args }, output);
  const text = (result?.content ?? []).map((c) => c.text).join("\n");
  console.log(`     ${name} ${JSON.stringify(args)}: ${text.match(/request_id\W+([0-9A-Z]+)/)?.[1] ?? "no request id"}`);
  return { isError: result?.isError === true, text };
}

/** Scripts a browser would run: no type, an empty one, JavaScript or a module; not JSON data blocks. */
const executableScripts = (html) =>
  [...html.matchAll(/<script\b([^>]*)>/gi)].filter(([, attrs]) =>
    ["", "module", "text/javascript", "application/javascript"]
      .includes((attrs.match(/(?:^|\s)type\s*=\s*["']?([^"'\s>]*)/i)?.[1] ?? "").toLowerCase())).length;

const htmlOf = (text) => text.slice(text.indexOf("\n### HTML ("));
const brandOf = (text) => JSON.parse(text.match(/\n### Brand\n(.+)\n/)?.[1] ?? "null");

const srv = process.env.OCTEN_LIVE_MCP_URL ? undefined
  : await startHttp({ OCTEN_API_URL: process.env.OCTEN_API_URL ?? "https://api.octen.ai" });
const url = process.env.OCTEN_LIVE_MCP_URL ?? `http://127.0.0.1:${srv.port}/mcp`;
try {
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "live-test", version: "1" } });
  console.log(`server ${init.serverInfo.name} ${init.serverInfo.version}`);
  const { tools } = await rpc("tools/list", {});
  const props = (name) => tools.find((t) => t.name === name).inputSchema.properties;
  check("the served definitions have the new parameters",
    props("extract").include_brand?.type === "boolean" && props("extract").include_html.properties.type.enum.includes("sanitized") &&
    "sort" in props("place_search").places.properties && "mode" in props("place_search").places.properties);

  const raw = await call("extract", { urls: [SITE], include_html: {} });
  const clean = await call("extract", { urls: [SITE], include_html: { type: "sanitized" } });
  const scripts = [raw, clean].map((r) => executableScripts(htmlOf(r.text)));
  console.log(`     html: ${htmlOf(raw.text).length} and ${htmlOf(clean.text).length} characters, ${scripts.join(" and ")} executable scripts`);
  check("raw HTML has executable scripts, sanitized HTML has none", !raw.isError && !clean.isError && scripts[0] > 0 && scripts[1] === 0, scripts);
  check("both keep the page", [raw, clean].every((r) => /<html[\s>]/i.test(htmlOf(r.text)) && /<\/html>/i.test(htmlOf(r.text)) && /<h1[\s>]/i.test(htmlOf(r.text))));
  check("without include_brand there is no brand", !raw.text.includes("### Brand") && raw.text.includes("### Content"));

  const branded = await call("extract", { urls: [SITE], include_brand: true, timeout: 60 });
  const brand = brandOf(branded.text);
  console.log(`     brand: ${JSON.stringify(brand)?.slice(0, 600)}`);
  check("include_brand prints the brand before the content", !branded.isError && brand?.name && brand.colors && brand.fonts &&
    branded.text.indexOf("### Brand") < branded.text.indexOf("### Content"), branded.text);

  const json = JSON.parse((await call("extract", { urls: [SITE], include_brand: true, timeout: 60 }, "json")).text);
  check("json output has the brand of the same site", json.data.results[0].brand?.name === brand?.name, JSON.stringify(json).slice(0, 800));

  const plain = await call("extract", { urls: [PLAIN_TEXT], include_brand: true, timeout: 60 });
  check("a plain-text page succeeds without a brand, and the warning names it", !plain.isError && plain.text.includes("**Status:** success") &&
    !plain.text.includes("### Brand") && new RegExp(`warning: .*${PLAIN_TEXT}`).test(plain.text), plain.text.slice(-600));

  const distances = async (places) => {
    const r = await call("place_search", { query: "coffee shop", ...POINT, places }, "json");
    // The API leaves out what it has no value for, so a card may come without a distance.
    const d = JSON.parse(r.text).data.places.map((p) => p.distance).filter((m) => typeof m === "number");
    console.log(`     distances: ${d.join(", ")}`);
    return d;
  };
  const sorted = (d) => d.every((m, i) => i === 0 || d[i - 1] <= m);
  const byDefault = await distances({ count: 20 });
  const byDistance = await distances({ count: 20, sort: "distance" });
  check("the comparison can tell: 5 distances or more each, and the default order is not nearest first",
    byDefault.length >= 5 && byDistance.length >= 5 && !sorted(byDefault));
  check("sort distance lists the nearest first", sorted(byDistance) && byDistance[0] < byDistance.at(-1), byDistance);

  // The reference does not say how lite results differ, so this shows only that the value is accepted.
  const lite = await call("place_search", { query: "coffee shop", ...POINT, places: { count: 3, mode: "lite" } });
  check("mode lite returns places", !lite.isError && /## Place 1/.test(lite.text), lite.text);

  const noPoint = await call("place_search", { query: "coffee shop", user_location: { city: "Seattle", country: "US" }, places: { sort: "distance" } });
  check("sort distance without a point is refused here", noPoint.isError && noPoint.text.startsWith('`places.sort` "distance" needs'), noPoint.text);
  const object = await call("extract", { urls: [SITE], include_brand: {} });
  check("include_brand takes a boolean only", object.isError && object.text.includes("include_brand"), object.text);
} finally {
  srv?.stop();
}
console.log(failures ? `FAILED: ${failures}` : "ALL OK");
process.exit(failures ? 1 : 0);
