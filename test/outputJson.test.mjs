/**
 * `?output=json`: the search tools and Search Agent return the API's JSON
 * response as their text content, so automation clients can map its fields.
 * Without it every tool keeps its Markdown rendering.
 */
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { startHttp } from "./helpers.mjs";

process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";

const { parseOutput } = await import("../dist/output.js");
const { _setFetchForTests } = await import("../dist/http.js");
const { handleSearch, handleBroadSearch } = await import("../dist/search.js");
const { handleNewsSearch } = await import("../dist/newsSearch.js");
const { handleBusinessSearch } = await import("../dist/businessSearch.js");
const { handlePlaceSearch } = await import("../dist/placeSearch.js");
const { handlePremierSearch } = await import("../dist/premierSearch.js");
const { handlePulseSearch } = await import("../dist/pulseSearch.js");
const { handleExtract } = await import("../dist/extract.js");
const { handleImageSearch } = await import("../dist/imageSearch.js");
const { handleVideoSearch } = await import("../dist/videoSearch.js");
const { handleDesignSearch } = await import("../dist/designSearch.js");
const agent = await import("../dist/searchAgent.js");

const JSON_CTX = { apiKey: "k", output: "json" };

function stub(body, status = 200) {
  _setFetchForTests(async () => ({ status, headers: new Headers(), json: async () => body }));
}
test.afterEach(() => _setFetchForTests());

const parsed = (r) => JSON.parse(r.content[0].text);

test("parseOutput: absent or blank is text, json and text are accepted in any case, anything else is refused", () => {
  for (const raw of [null, undefined, "", "  "]) assert.deepEqual(parseOutput(raw), { output: "text" });
  assert.deepEqual(parseOutput("json"), { output: "json" });
  assert.deepEqual(parseOutput(" JSON "), { output: "json" });
  assert.deepEqual(parseOutput("text"), { output: "text" });
  const bad = parseOutput("markdown");
  assert.ok("error" in bad && /output must be json or text/.test(bad.error), JSON.stringify(bad));
});

const SEARCH_TOOLS = [
  ["search", handleSearch, { query: "q" }, { results: [{ title: "T", url: "https://a.example" }] }],
  ["broad_search", handleBroadSearch, { query: "q" }, { queries: ["q1"], search_results: [{ query: "q1", results: [{ title: "T", url: "https://a.example" }] }] }],
  ["news_search", handleNewsSearch, { query: "q" }, { results: [{ title: "T", url: "https://a.example" }], subjects: [] }],
  ["business_search", handleBusinessSearch, { query: "q" }, { results: [{ title: "T", url: "https://a.example" }], entities: [] }],
  ["place_search", handlePlaceSearch, { query: "q" }, { places: [{ name: "P" }], results: [] }],
  ["premier_search", handlePremierSearch, { query: "q" }, { results: [{ title: "T", url: "https://a.example" }] }],
  ["pulse_search", handlePulseSearch, { query: "q" }, { results: [{ title: "T", url: "a.example" }] }],
  ["extract", handleExtract, { urls: ["https://a.example"] }, { results: [{ url: "https://a.example", content: "C" }] }],
  ["image_search", handleImageSearch, { query: "q" }, { results: [{ title: "T", url: "https://a.example/i.png" }] }],
  ["video_search", handleVideoSearch, { query: "q" }, { results: [{ title: "T", url: "https://a.example/v" }] }],
  ["design_search", handleDesignSearch, { query: "q" }, { images: [{ url: "https://a.example/d.png" }], results: [] }],
];

for (const [name, handle, args, data] of SEARCH_TOOLS) {
  test(`${name}: output json returns the API response unchanged`, async () => {
    const body = { code: 0, msg: "ok", request_id: "req-1", data, meta: { usage: { units: 1 } } };
    stub(body);
    const r = await handle(args, JSON_CTX);
    assert.ok(!r.isError, r.content[0].text);
    assert.deepEqual(parsed(r), body);
  });
}

// An empty list is still an answer: a JSON client maps an empty array, it cannot parse "No results".
test("search: output json returns the response when there are no results", async () => {
  const body = { code: 0, request_id: "req-2", data: { results: [] }, meta: {} };
  stub(body);
  const r = await handleSearch({ query: "nothing" }, JSON_CTX);
  assert.ok(!r.isError);
  assert.deepEqual(parsed(r), body);
});

test("search: an API error stays a text error under output json", async () => {
  stub({ code: 1001, msg: "bad key", request_id: "req-3" });
  const r = await handleSearch({ query: "q" }, JSON_CTX);
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /code=1001 msg=bad key/);
});

test("search: without output json the Markdown rendering is unchanged", async () => {
  stub({ code: 0, data: { results: [{ title: "T", url: "https://a.example" }] }, meta: {} });
  const r = await handleSearch({ query: "q" }, { apiKey: "k" });
  assert.match(r.content[0].text, /^## Result 1\/1: T/);
});

test("search_agent: output json returns the submit response", async () => {
  const body = { task_id: "task_0123456789abcdef0123456789abcdef", status: "queued", tier: "auto" };
  stub(body, 202);
  const r = await agent.handleSearchAgent({ query: "q" }, JSON_CTX);
  assert.ok(!r.isError, r.content[0].text);
  assert.deepEqual(parsed(r), body);
});

test("search_agent_result: output json returns a finished task as the API returned it", async () => {
  agent._setAgentTimingForTests({ windowMs: 200, intervalMs: 20 });
  const task = { task_id: "task_0123456789abcdef0123456789abcdef", status: "succeeded", tier: "low", output: { content: "A" }, basis: [] };
  stub(task);
  const r = await agent.handleSearchAgentResult({ task_id: task.task_id }, JSON_CTX);
  assert.ok(!r.isError, r.content[0].text);
  assert.deepEqual(parsed(r), task);
});

// A client looping on status needs the last task it saw, not a sentence about it.
test("search_agent_result: output json returns the last task seen when the wait ends while it runs", async () => {
  agent._setAgentTimingForTests({ windowMs: 400, intervalMs: 20 });
  const task = { task_id: "task_0123456789abcdef0123456789abcdef", status: "running", tier: "high" };
  stub(task);
  const r = await agent.handleSearchAgentResult({ task_id: task.task_id }, JSON_CTX);
  assert.ok(!r.isError, r.content[0].text);
  assert.deepEqual(parsed(r), task);
});

async function post(port, query, body) {
  const res = await fetch(`http://127.0.0.1:${port}/mcp${query}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "x-api-key": "k" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const data = text.split("\n").filter((l) => l.startsWith("data: ")).pop();
  return { status: res.status, msg: data ? JSON.parse(data.slice(6)) : (text ? JSON.parse(text) : undefined) };
}

test("HTTP: ?output=json reaches the tool, text and the default stay Markdown, a bad value is a 400", async (t) => {
  const body = { code: 0, request_id: "req-h", data: { results: [{ title: "T", url: "https://a.example" }] }, meta: {} };
  const up = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise((r) => up.listen(0, r));
  t.after(() => up.close());
  const srv = await startHttp({ OCTEN_API_URL: `http://127.0.0.1:${up.address().port}` });
  t.after(() => srv.stop());
  const callSearch = (query) => post(srv.port, query, {
    jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "search", arguments: { query: "q" } },
  });
  const json = await callSearch("?output=json");
  assert.deepEqual(JSON.parse(json.msg.result.content[0].text), body);
  for (const q of ["", "?output=text"]) {
    const md = await callSearch(q);
    assert.match(md.msg.result.content[0].text, /^## Result 1\/1: T/, q);
  }
  const bad = await callSearch("?output=xml");
  assert.equal(bad.status, 400);
  assert.match(bad.msg.error.message, /output must be json or text/);
});

// A gateway's own error body has no request_id; under output json it must not pass as Octen's answer.
for (const [name, handle, args] of SEARCH_TOOLS) {
  test(`${name}: output json reports a gateway 503 as an error`, async () => {
    stub({ message: "upstream unavailable" }, 503);
    const r = await handle(args, JSON_CTX);
    assert.equal(r.isError, true, r.content[0].text);
    assert.match(r.content[0].text, /HTTP 503 — upstream unavailable/);
  });
}

for (const status of ["failed", "cancelled"]) {
  test(`search_agent_result: output json keeps a ${status} task an error`, async () => {
    agent._setAgentTimingForTests({ windowMs: 200, intervalMs: 20 });
    const id = "task_0123456789abcdef0123456789abcdef";
    stub({ task_id: id, status, error: { code: "X", message: "boom" } });
    const r = await agent.handleSearchAgentResult({ task_id: id }, JSON_CTX);
    assert.equal(r.isError, true, r.content[0].text);
  });
}

test("search_agent_result: output json makes a wait with no task seen an error, not prose", async () => {
  agent._setAgentTimingForTests({ windowMs: 120, intervalMs: 20 });
  stub({ message: "upstream unavailable" }, 503);
  const r = await agent.handleSearchAgentResult({ task_id: "task_0123456789abcdef0123456789abcdef" }, JSON_CTX);
  assert.equal(r.isError, true, r.content[0].text);
  assert.match(r.content[0].text, /search_agent_result/);
});

// A 200 from something that is not the Octen API (OCTEN_API_URL pointed elsewhere) is not an answer.
test("search: output json reports a 200 body without a request_id as an error", async () => {
  stub({ data: { results: [] } });
  const r = await handleSearch({ query: "q" }, JSON_CTX);
  assert.equal(r.isError, true, r.content[0].text);
  assert.match(r.content[0].text, /not an Octen response/);
});

// Only a finished task for the id asked about is an answer; anything else would be read as one.
const ID = "task_0123456789abcdef0123456789abcdef";
const NOT_ANSWERS = [
  ["an unknown status", { task_id: ID, status: "expired" }],
  ["no status", { task_id: ID, message: "upstream unavailable" }],
  ["another task's id", { task_id: "task_ffffffffffffffffffffffffffffffff", status: "succeeded", output: { content: "A" } }],
];
for (const [what, body] of NOT_ANSWERS) {
  test(`search_agent_result: output json makes ${what} an error`, async () => {
    agent._setAgentTimingForTests({ windowMs: 200, intervalMs: 20 });
    stub(body);
    const r = await agent.handleSearchAgentResult({ task_id: ID }, JSON_CTX);
    assert.equal(r.isError, true, r.content[0].text);
    assert.match(r.content[0].text, new RegExp(ID));
  });
}

// Another task's snapshot is not this task's progress, even while it runs.
test("search_agent_result: output json makes another task's running snapshot an error", async () => {
  agent._setAgentTimingForTests({ windowMs: 400, intervalMs: 20 });
  stub({ task_id: "task_ffffffffffffffffffffffffffffffff", status: "running" });
  const r = await agent.handleSearchAgentResult({ task_id: ID }, JSON_CTX);
  assert.equal(r.isError, true, r.content[0].text);
  assert.match(r.content[0].text, new RegExp(ID));
});

// A running snapshot followed by failed polls cannot vouch for the task's state now.
test("search_agent_result: output json reports a failed last poll as an error, not a stale running task", async () => {
  agent._setAgentTimingForTests({ windowMs: 400, intervalMs: 20 });
  let n = 0;
  _setFetchForTests(async () => (n++ === 0
    ? { status: 200, headers: new Headers(), json: async () => ({ task_id: ID, status: "running" }) }
    : { status: 503, headers: new Headers(), json: async () => ({ message: "upstream unavailable" }) }));
  const r = await agent.handleSearchAgentResult({ task_id: ID }, JSON_CTX);
  assert.ok(n > 1, "polled more than once");
  assert.equal(r.isError, true, r.content[0].text);
  assert.match(r.content[0].text, new RegExp(ID));
  assert.match(r.content[0].text, /upstream unavailable/);
});
