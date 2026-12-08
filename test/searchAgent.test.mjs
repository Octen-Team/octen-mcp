/** search_agent and search_agent_result: submit, bounded polling, rendering, and exits that keep the task_id.
 * Task fixtures follow GET /v1/agent/{task_id} as served on 2026-12-08. */
import test from "node:test";
import assert from "node:assert/strict";

process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";

const agent = await import("../dist/searchAgent.js");
const { _setFetchForTests } = await import("../dist/http.js");

const TASK_ID = "agent-7f3c2a9e4b1d4c6f8a0e5b2d9c1f6a37";

function task(over = {}) {
  return {
    request_id: "20261208063615589IJY86BB7C4",
    task_id: TASK_ID,
    tier: "low",
    status: "succeeded",
    previous_task_id: null,
    stop_reason: "schema_satisfied",
    choices: [{ message: { role: "assistant", content: "Answer text [^1]", annotations: [] } }],
    created_at: 1796710090,
    completed_at: 1796710108,
    meta: { latency: 17598, billed_tier: "low", cost: 0.05 },
    ...over,
  };
}
const running = (status = "running") =>
  ({ request_id: "r", task_id: TASK_ID, tier: "medium", status, created_at: 1796710090 });
const envelope = (code, msg) => ({ code, msg, request_id: "20261208000000000ABCDEFGHIJ" });
const cite = (url, title, s, e) => ({ type: "url_citation", url_citation: { url, title, start_index: s, end_index: e } });

/** A scripted reply: [status, body] or an Error to throw, or { status, bodyError }. */
function reply(r) {
  if (r instanceof Error) throw r;
  if (r.bodyError) return { status: r.status, headers: new Headers(), json: async () => { throw r.bodyError; } };
  const [status, body] = r;
  return { status, headers: new Headers(), json: async () => body };
}

/** Route by method: POST replies and GET replies are separate scripts; the last entry repeats. */
function scriptAgent({ post = [], get = [] } = {}) {
  const calls = [];
  const idx = { POST: 0, GET: 0 };
  _setFetchForTests(async (url, init) => {
    const method = init.method ?? "GET";
    calls.push({ method, url: String(url), body: init.body ? JSON.parse(init.body) : undefined });
    const list = method === "POST" ? post : get;
    return reply(list[Math.min(idx[method]++, list.length - 1)]);
  });
  return {
    calls,
    posts: () => calls.filter((c) => c.method === "POST"),
    gets: () => calls.filter((c) => c.method === "GET"),
  };
}

const textOf = (r) => r.content.map((c) => c.text).join("\n");

test.beforeEach(() => agent._setAgentTimingForTests({ windowMs: 200, intervalMs: 20 }));

// ---- search_agent_result ------------------------------------------------

test("a finished task returns on the first GET without waiting", async () => {
  const s = scriptAgent({ get: [[200, task()]] });
  const out = await agent.handleSearchAgentResult({ task_id: TASK_ID });
  assert.equal(s.gets().length, 1);
  assert.ok(s.gets()[0].url.endsWith(`/v1/agent/${TASK_ID}`));
  assert.ok(!out.isError);
  assert.match(textOf(out), /Answer text \[\^1\]/);
  assert.match(textOf(out), /Status: succeeded · tier low \(billed low, \$0\.05\) · task_id agent-7f3c/);
  assert.match(textOf(out), /previous_task_id/);
});

test("citations render in annotation order for non-ASCII content", async () => {
  const content = "Le prix Nobel 2026 a été décerné à trois scientifiques[^1] 🧬 pour l'optogénétique[^2].";
  scriptAgent({ get: [[200, task({ choices: [{ message: { role: "assistant", content,
    annotations: [cite("https://a.example/1", "First", 15, 19), cite("https://b.example/2", "Second", 28, 32)] } }] })]] });
  const text = textOf(await agent.handleSearchAgentResult({ task_id: TASK_ID }));
  assert.ok(text.includes(content), "the answer was rewritten");
  const sources = text.slice(text.indexOf("Sources:"));
  assert.match(sources, /\[1\] First — https:\/\/a\.example\/1\n\[2\] Second — https:\/\/b\.example\/2/);
});

test("duplicate citation URLs are listed once", async () => {
  scriptAgent({ get: [[200, task({ choices: [{ message: { role: "assistant", content: "x[^1] y[^1] z[^2] w[^1]",
    annotations: [cite("https://a.example", "A", 1, 5), cite("https://a.example", "A", 7, 11),
      cite("https://b.example", "B", 13, 17), cite("https://a.example", "A", 19, 23)] } }] })]] });
  const text = textOf(await agent.handleSearchAgentResult({ task_id: TASK_ID }));
  const lines = text.slice(text.indexOf("Sources:")).split("\n").filter((l) => /^\[\d+\]/.test(l));
  assert.deepEqual(lines, ["[1] A — https://a.example", "[2] B — https://b.example"]);
});

test("json_schema content is the first block on its own", async () => {
  const json = '{"laureates":[{"name":"A"}]}';
  const out = await (scriptAgent({ get: [[200, task({ choices: [{ message: { role: "assistant", content: json,
    annotations: [cite("https://a.example", "A", 0, 0)] } }] })]] }), agent.handleSearchAgentResult({ task_id: TASK_ID }));
  assert.equal(out.content[0].text, json);
  assert.match(out.content[1].text, /Status: succeeded/);
  assert.match(out.content[1].text, /https:\/\/a\.example/);
});

test("a JSON answer keeps the incomplete and follow-up notes in the second block", async () => {
  const json = '{"laureates":[]}';
  const out = await (scriptAgent({ get: [[200, task({ stop_reason: "budget_reached",
    choices: [{ message: { role: "assistant", content: json, annotations: [] } }] })]] }), agent.handleSearchAgentResult({ task_id: TASK_ID }));
  assert.equal(out.content[0].text, json);
  assert.match(out.content[1].text, /may be incomplete/);
  assert.match(out.content[1].text, /previous_task_id/);
});

// An auto task reports billed_tier "auto" and a usage cost; shape from a live run on 2026-12-08.
test("an auto task shows its billed tier and usage cost unchanged", async () => {
  scriptAgent({ get: [[200, task({ tier: "auto", meta: { latency: 1, billed_tier: "auto", cost: 0.017568 } })]] });
  assert.match(textOf(await agent.handleSearchAgentResult({ task_id: TASK_ID })), /tier auto \(billed auto, \$0\.017568\)/);
});

test("budget_reached and time_limit_reached add the incomplete note", async () => {
  for (const stop_reason of ["budget_reached", "time_limit_reached"]) {
    scriptAgent({ get: [[200, task({ stop_reason })]] });
    assert.match(textOf(await agent.handleSearchAgentResult({ task_id: TASK_ID })), /may be incomplete/, stop_reason);
  }
});

test("failed is an error and says it is not billed", async () => {
  scriptAgent({ get: [[200, task({ status: "failed", stop_reason: "error", choices: undefined,
    error: { code: "AGENT_TIMEOUT", message: "The task timed out." }, meta: undefined })]] });
  const out = await agent.handleSearchAgentResult({ task_id: TASK_ID });
  assert.equal(out.isError, true);
  assert.match(textOf(out), /Failed \(AGENT_TIMEOUT\): The task timed out\. · task_id agent-7f3c.* · Failed tasks are not billed\./);
});

test("cancelled shows the billed amount when present", async () => {
  scriptAgent({ get: [[200, task({ status: "cancelled", stop_reason: "cancelled", choices: undefined,
    meta: { billed_tier: "medium", cost: 0.2 } })]] });
  assert.match(textOf(await agent.handleSearchAgentResult({ task_id: TASK_ID })), /Cancelled · task_id agent-7f3c\w+ · billed \$0\.2/);
});

test("still running after the window returns the task_id without error", async () => {
  scriptAgent({ get: [[200, running()]] });
  const out = await agent.handleSearchAgentResult({ task_id: TASK_ID });
  assert.ok(!out.isError);
  assert.match(textOf(out), /Still running \(status running\) after \d+s · tier medium · task_id agent-7f3c/);
  assert.match(textOf(out), /Call search_agent_result with this task_id/);
  assert.match(textOf(out), /Do not call search_agent again for the same question/);
});

test("GET 429 and 5xx keep polling", async () => {
  const s = scriptAgent({ get: [[429, envelope(429, "Exceeding the rate limit.")], [502, { error: "bad gateway" }], [200, task()]] });
  const out = await agent.handleSearchAgentResult({ task_id: TASK_ID });
  assert.ok(!out.isError);
  assert.equal(s.gets().length, 3);
  assert.match(textOf(out), /Answer text/);
});

test("a last GET error at the window end is reported as still running", async () => {
  scriptAgent({ get: [[500, envelope(500, "Internal error")]] });
  const out = await agent.handleSearchAgentResult({ task_id: TASK_ID });
  assert.ok(!out.isError, "a transient error at the window end must not read as a failure");
  assert.match(textOf(out), /task_id agent-7f3c/);
  assert.match(textOf(out), /Internal error/);
});

test("GET 401 stops at once and keeps the task_id", async () => {
  const s = scriptAgent({ get: [[401, envelope(401, "Invalid API key.")], [200, task()]] });
  const out = await agent.handleSearchAgentResult({ task_id: TASK_ID });
  assert.equal(s.gets().length, 1);
  assert.equal(out.isError, true);
  assert.match(textOf(out), /task_id agent-7f3c/);
});

// A hop in front of the API can answer 404 with a code and the request_id but in its own words.
test("a 404 that is not the API's own task-not-found keeps the task_id and the do-not-resubmit line", async () => {
  scriptAgent({ get: [[404, { code: 404, message: "Not Found", request_id: "20261208000000000ABCDEFGHIJ" }]] });
  const out = await agent.handleSearchAgentResult({ task_id: TASK_ID });
  assert.equal(out.isError, true);
  assert.match(textOf(out), /task_id agent-7f3c/);
  assert.match(textOf(out), /Do not call search_agent again/);
  assert.doesNotMatch(textOf(out), /does not exist or has expired/);
});

test("a task_id that cannot be URL-encoded is refused as invalid, not thrown", async () => {
  const s = scriptAgent({ get: [[200, task()]] });
  const out = await agent.handleSearchAgentResult({ task_id: "agent-\uD800" });
  assert.equal(out.isError, true);
  assert.match(textOf(out), /Invalid task_id/);
  assert.equal(s.calls.length, 0);
});

test("a missing API key is reported per transport and nothing is sent", async () => {
  const s = scriptAgent({ post: [[200, task()]], get: [[200, task()]] });
  for (const call of [() => agent.handleSearchAgent({ query: "q" }, { transport: "http" }),
                      () => agent.handleSearchAgentResult({ task_id: TASK_ID }, { transport: "http" })]) {
    assert.match(textOf(await call()), /No API key on this request/);
  }
  const saved = process.env.OCTEN_API_KEY;
  delete process.env.OCTEN_API_KEY;
  try {
    assert.match(textOf(await agent.handleSearchAgent({ query: "q" })), /OCTEN_API_KEY env var is not set/);
    assert.match(textOf(await agent.handleSearchAgentResult({ task_id: TASK_ID })), /OCTEN_API_KEY env var is not set/);
  } finally { process.env.OCTEN_API_KEY = saved; }
  assert.equal(s.calls.length, 0);
});

test("an Octen 4xx other than 404 keeps the task_id and never says the task expired", async () => {
  for (const code of [400, 401, 403]) {
    scriptAgent({ get: [[code, envelope(code, "Refused.")]] });
    const text = textOf(await agent.handleSearchAgentResult({ task_id: TASK_ID }));
    assert.match(text, /task_id agent-7f3c/, `${code}`);
    assert.match(text, /Do not call search_agent again/, `${code}`);
    assert.doesNotMatch(text, /does not exist or has expired/, `${code}`);
  }
});

test("a queued task is polled like a running one", async () => {
  let s = scriptAgent({ get: [[200, running("queued")], [200, running()], [200, task()]] });
  let out = await agent.handleSearchAgentResult({ task_id: TASK_ID });
  assert.equal(s.gets().length, 3);
  assert.match(textOf(out), /Answer text/);

  scriptAgent({ get: [[200, running("queued")]] });
  out = await agent.handleSearchAgentResult({ task_id: TASK_ID });
  assert.ok(!out.isError);
  assert.match(textOf(out), /^Still running \(status queued\)/);
});

// The window must stay under the MCP SDK's 60s default request timeout and match the 45s the text promises.
test("the default window is 45s with a 3s interval, as the tool text says", async () => {
  const d = agent._setAgentTimingForTests();
  agent._setAgentTimingForTests({ windowMs: 200, intervalMs: 20 });
  assert.deepEqual(d, { windowMs: 45_000, intervalMs: 3_000 });
  assert.ok(d.windowMs < 60_000);
  assert.match(agent.searchAgentResultTool.description, /Waits up to 45 seconds/);
  assert.match(agent.searchAgentTool.description, /waits up to 45 seconds/);
  scriptAgent({ post: [[200, { request_id: "r", task_id: TASK_ID, tier: "low", status: "queued" }]] });
  assert.match(textOf(await agent.handleSearchAgent({ query: "q" })), /Each call waits up to 45 seconds\./);
});

// A misrouted deployment answers with a plain 404 (seen with /monitors, 2026-12-03); polling it would never end.
test("a permanent 4xx without an Octen envelope ends the wait at once", async () => {
  const cases = {
    "404 text page": [{ status: 404, bodyError: new SyntaxError("Unexpected token '<'") }, /HTTP 404/],
    "403 plain JSON": [[403, { error: "forbidden" }], /HTTP 403 — forbidden/],
  };
  for (const [name, [r, re]] of Object.entries(cases)) {
    const s = scriptAgent({ get: [r, [200, task()]] });
    const out = await agent.handleSearchAgentResult({ task_id: TASK_ID });
    assert.equal(s.gets().length, 1, `${name}: kept polling`);
    assert.equal(out.isError, true, name);
    assert.match(textOf(out), re, name);
    assert.match(textOf(out), /task_id agent-7f3c/, name);
    // Not an Octen answer, so nothing says the task is gone: a resubmit would bill again.
    assert.doesNotMatch(textOf(out), /does not exist or has expired/, name);
    assert.match(textOf(out), /Do not call search_agent again/, name);
  }
});

test("a progress send that never settles does not hold the call past the window", async () => {
  scriptAgent({ get: [[200, running()]] });
  const call = agent.handleSearchAgentResult({ task_id: TASK_ID }, { apiKey: "k", sendProgress: () => new Promise(() => {}) });
  const hung = new Promise((r) => setTimeout(() => r("hung"), 2000));
  const out = await Promise.race([call, hung]);
  assert.notEqual(out, "hung", "the call waited on a stalled progress send");
  assert.match(textOf(out), /Still running/);
});

test("404 says the task does not exist or has expired", async () => {
  scriptAgent({ get: [[404, envelope(404, "Task not found or expired.")]] });
  const out = await agent.handleSearchAgentResult({ task_id: TASK_ID });
  assert.equal(out.isError, true);
  assert.match(textOf(out), /does not exist or has expired/);
});

test("invalid task_ids are refused without a request", async () => {
  for (const task_id of [".", "..", "x/events"]) {
    const s = scriptAgent({ get: [[200, task()]] });
    const out = await agent.handleSearchAgentResult({ task_id });
    assert.equal(out.isError, true, task_id);
    assert.equal(s.calls.length, 0, `${task_id} reached the API`);
  }
});

test("an aborted signal ends the call at once and sends no further GET", async () => {
  agent._setAgentTimingForTests({ windowMs: 5000, intervalMs: 20 });
  const ac = new AbortController();
  let n = 0;
  _setFetchForTests(async () => {
    n++;
    if (n === 1) setTimeout(() => ac.abort(), 1);
    return reply([200, running()]);
  });
  const t0 = Date.now();
  await agent.handleSearchAgentResult({ task_id: TASK_ID }, { apiKey: "k", signal: ac.signal });
  assert.ok(Date.now() - t0 < 1000, `kept looping for ${Date.now() - t0}ms after the abort`);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(n, 1, "polled again after the client gave up");
});

test("progress is sent per poll only when sendProgress is present, and a throwing sender does not fail the call", async () => {
  scriptAgent({ get: [[200, running()], [200, running()], [200, task()]] });
  const sent = [];
  await agent.handleSearchAgentResult({ task_id: TASK_ID },
    { apiKey: "k", sendProgress: async (p, m) => { sent.push([p, m]); } });
  assert.ok(sent.length >= 1);
  assert.match(sent[0][1], /running/);

  scriptAgent({ get: [[200, running()], [200, task()]] });
  const out = await agent.handleSearchAgentResult({ task_id: TASK_ID },
    { apiKey: "k", sendProgress: async () => { throw new Error("No connection established"); } });
  assert.ok(!out.isError);
  assert.match(textOf(out), /Answer text/);
});

test("a GET lost on the connection keeps polling and never reads as a failure", async () => {
  const reset = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
  const s = scriptAgent({ get: [reset(), reset(), [200, task()]] });
  const out = await agent.handleSearchAgentResult({ task_id: TASK_ID });
  assert.ok(!out.isError, textOf(out));
  assert.match(textOf(out), /Answer text/);
  assert.equal(s.gets().length, 3);
});

test("408, a bare 429 and an enveloped 2xx without a task keep polling", async () => {
  const cases = {
    "408 plain": [408, { error: "timeout" }],
    "408 enveloped": [408, envelope(408, "Request timeout")],
    "429 plain": [429, { error: "too many requests" }],
    "200 enveloped, no task": [200, envelope(0, "ok")],
  };
  for (const [name, r] of Object.entries(cases)) {
    const s = scriptAgent({ get: [r, [200, task()]] });
    const out = await agent.handleSearchAgentResult({ task_id: TASK_ID });
    assert.ok(!out.isError, `${name}: ${textOf(out)}`);
    assert.match(textOf(out), /Answer text/, name);
    assert.equal(s.gets().length, 2, name);
  }
});

test("a status the API does not document is reported, not polled, and not read as a failure", async () => {
  const s = scriptAgent({ get: [[200, { ...running(), status: "paused" }], [200, task()]] });
  const out = await agent.handleSearchAgentResult({ task_id: TASK_ID });
  assert.equal(s.gets().length, 1);
  assert.ok(!out.isError);
  assert.match(textOf(out), /Unexpected status "paused" · task_id agent-7f3c/);
  assert.match(textOf(out), /Do not call search_agent again/);
});

test("the last GET is cut to the window, not rounded up past it", async () => {
  agent._setAgentTimingForTests({ windowMs: 1500, intervalMs: 20 });
  _setFetchForTests((url, init) => new Promise((_, reject) =>
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })));
  const keepAlive = setTimeout(() => {}, 5000); // AbortSignal.timeout is unref'd; a mocked fetch holds no socket
  const t0 = Date.now();
  const out = await agent.handleSearchAgentResult({ task_id: TASK_ID }).finally(() => clearTimeout(keepAlive));
  assert.ok(Date.now() - t0 < 1600, `ran ${Date.now() - t0}ms past a 1500ms window`);
  assert.ok(!out.isError);
  assert.match(textOf(out), /^No result yet after \d+s · task_id agent-7f3c[\s\S]*Last check failed: .*timed out/);
});

/** A fetch that never answers on its own and rejects when its signal aborts, as undici does. */
function hangingFetch(counter) {
  return (url, init) => {
    counter.n++;
    return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true }));
  };
}

test("a cancel reaches a GET in flight and ends the call", async () => {
  agent._setAgentTimingForTests({ windowMs: 5000, intervalMs: 20 });
  const ac = new AbortController();
  const c = { n: 0 };
  _setFetchForTests(hangingFetch(c));
  setTimeout(() => ac.abort(), 50);
  const t0 = Date.now();
  await agent.handleSearchAgentResult({ task_id: TASK_ID }, { apiKey: "k", signal: ac.signal });
  assert.ok(Date.now() - t0 < 500, `the GET in flight ignored the cancel for ${Date.now() - t0}ms`);
  assert.equal(c.n, 1);
});

test("a cancel cuts the wait between polls short", async () => {
  agent._setAgentTimingForTests({ windowMs: 10_000, intervalMs: 5000 });
  const ac = new AbortController();
  scriptAgent({ get: [[200, running()]] });
  setTimeout(() => ac.abort(), 50);
  const t0 = Date.now();
  await agent.handleSearchAgentResult({ task_id: TASK_ID }, { apiKey: "k", signal: ac.signal });
  assert.ok(Date.now() - t0 < 500, `slept through the cancel for ${Date.now() - t0}ms`);
});

test("a cancel reaches the submit in flight", async () => {
  const ac = new AbortController();
  const c = { n: 0 };
  _setFetchForTests(hangingFetch(c));
  setTimeout(() => ac.abort(), 50);
  const t0 = Date.now();
  const out = await agent.handleSearchAgent({ query: "q" }, { apiKey: "k", signal: ac.signal });
  assert.ok(Date.now() - t0 < 500, `the POST in flight ignored the cancel for ${Date.now() - t0}ms`);
  assert.equal(c.n, 1, "retried a POST that may have created a task");
  assert.match(textOf(out), MAYBE_CREATED);
});

test("an earlier failed check is dropped once a later one answers", async () => {
  scriptAgent({ get: [[502, { error: "bad gateway" }], [200, running()]] });
  const text = textOf(await agent.handleSearchAgentResult({ task_id: TASK_ID }));
  assert.match(text, /^Still running/);
  assert.doesNotMatch(text, /Last check failed/);
});

test("a succeeded task without a tier does not print one", async () => {
  scriptAgent({ get: [[200, task({ tier: undefined })]] });
  assert.match(textOf(await agent.handleSearchAgentResult({ task_id: TASK_ID })), /^Status: succeeded · task_id agent-7f3c/);
});

test("a succeeded task with no answer text says so", async () => {
  scriptAgent({ get: [[200, task({ choices: [] })]] });
  const out = await agent.handleSearchAgentResult({ task_id: TASK_ID });
  assert.match(textOf(out), /The task succeeded but returned no answer text\./);
});

// ---- search_agent -------------------------------------------------------

const QUEUED = { request_id: "20261016092031207H5RC2LJ9ZB", task_id: TASK_ID, tier: "low", status: "queued", created_at: 1793608547 };
const INFLIGHT_MSG = "Too many agent tasks in progress for this account. Wait for running tasks to finish before submitting more.";
const MAYBE_CREATED = /may have been created and billed, but no task_id came back/;

// The API's own default tier (docs.octen.ai/api-reference/post-search-agent).
test("defaults to tier auto, as the API does, and sends query as one user message", async () => {
  const s = scriptAgent({ post: [[200, QUEUED]], get: [[200, task()]] });
  await agent.handleSearchAgent({ query: "Who won?" });
  assert.equal(s.posts().length, 1);
  assert.ok(s.posts()[0].url.endsWith("/v1/agent"));
  assert.deepEqual(s.posts()[0].body, { messages: [{ role: "user", content: "Who won?" }], tier: "auto" });
  assert.equal(agent.searchAgentTool.inputSchema.properties.tier.default, "auto");
});

test("tier, response_format and previous_task_id pass through unchanged", async () => {
  const response_format = { type: "json_schema", schema: { type: "object", properties: { a: { type: "string" } }, required: ["a"] } };
  const s = scriptAgent({ post: [[200, QUEUED]], get: [[200, task()]] });
  await agent.handleSearchAgent({ query: "q", tier: "high", response_format, previous_task_id: "agent-prev" });
  assert.deepEqual(s.posts()[0].body,
    { messages: [{ role: "user", content: "q" }], tier: "high", response_format, previous_task_id: "agent-prev" });
  assert.ok(!("stream" in s.posts()[0].body));
});

test("a POST that may have reached the API is not retried and warns about double billing", async () => {
  const reset = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
  const cases = {
    "reset after send": reset,
    "200 with an unreadable body": { status: 200, bodyError: Object.assign(new TypeError("terminated"), { cause: { code: "UND_ERR_SOCKET" } }) },
    "502 that is not Octen's": [502, { error: "bad gateway" }],
    "503 from a hop that keeps the request_id": [503, { code: 503, message: "upstream timeout", request_id: "20261208000000000ABCDEFGHIJ" }],
    "500 with code 0": [500, { code: 0, msg: "success", request_id: "20261208000000000ABCDEFGHIJ" }],
    "200 envelope with code 0 and no task_id": [200, { code: 0, msg: "ok", request_id: "20261208000000000ABCDEFGHIJ" }],
    "200 envelope with an error code and no task_id": [200, { code: 7, msg: "x", request_id: "20261208000000000ABCDEFGHIJ" }],
    "200 with a task_id that cannot be URL-encoded": [200, { ...QUEUED, task_id: "agent-\uD800" }],
    "408 from a hop that keeps the request_id": [408, { code: 408, message: "Request Timeout", request_id: "20261208000000000ABCDEFGHIJ" }],
  };
  for (const [name, r] of Object.entries(cases)) {
    const s = scriptAgent({ post: [r, [200, QUEUED]], get: [[200, task()]] });
    const out = await agent.handleSearchAgent({ query: "q" });
    assert.equal(s.posts().length, 1, `${name}: retried a POST that may have created a task`);
    assert.equal(out.isError, true, name);
    assert.match(textOf(out), MAYBE_CREATED, name);
  }
});

test("an envelope error means no task was created", async () => {
  scriptAgent({ post: [[400, envelope(400, "Param tier is invalid.")]] });
  let out = await agent.handleSearchAgent({ query: "q" });
  assert.equal(out.isError, true);
  assert.match(textOf(out), /Param tier is invalid\./);
  assert.doesNotMatch(textOf(out), MAYBE_CREATED);

  scriptAgent({ post: [[500, envelope(500, "Internal error")]] });
  out = await agent.handleSearchAgent({ query: "q" });
  assert.match(textOf(out), /No task was created; it is safe to retry\./);
  assert.doesNotMatch(textOf(out), MAYBE_CREATED);
});

test("the in-flight limit 429 suggests fetching existing tasks", async () => {
  scriptAgent({ post: [[429, envelope(429, INFLIGHT_MSG)]] });
  const text = textOf(await agent.handleSearchAgent({ query: "q" }));
  assert.ok(text.includes(INFLIGHT_MSG));
  assert.match(text, /Fetch the tasks already submitted with search_agent_result before starting another\./);
});

test("a QPS 429 is relayed verbatim without the in-flight hint", async () => {
  scriptAgent({ post: [[429, envelope(429, "Exceeding the rate limit.")]] });
  const text = textOf(await agent.handleSearchAgent({ query: "q" }));
  assert.match(text, /Exceeding the rate limit\./);
  assert.doesNotMatch(text, /already submitted/);
});

test("previous_task_id 400 is relayed verbatim", async () => {
  scriptAgent({ post: [[400, envelope(400, "Param previous_task_id must refer to a succeeded task.")]] });
  const out = await agent.handleSearchAgent({ query: "q", previous_task_id: "agent-running" });
  assert.equal(out.isError, true);
  assert.match(textOf(out), /Param previous_task_id must refer to a succeeded task\./);
});

// The hosted edge recycles connections about every 245s (probe 2026-12-08), so
// the billed submit returns at once instead of holding the call open.
test("a 2xx submit with an unusable task_id is treated as possibly created", async () => {
  for (const id of ["", "  ", "a/b"]) {
    scriptAgent({ post: [[200, { ...QUEUED, task_id: id }]] });
    const out = await agent.handleSearchAgent({ query: "q" });
    assert.equal(out.isError, true, JSON.stringify(id));
    assert.match(textOf(out), MAYBE_CREATED, JSON.stringify(id));
  }
});

test("the submit line shows the tier the API resolved", async () => {
  scriptAgent({ post: [[200, { ...QUEUED, tier: "high" }]] });
  const text = textOf(await agent.handleSearchAgent({ query: "q", tier: "auto" }));
  assert.match(text, /^Submitted · tier high · /);
});

// Only what the public API reference states: its prices and that auto is billed by usage.
const UNDOCUMENTED = /\$5|\$1\b|more than high|about \d|minutes|usually takes/;
test("tool text makes no claims beyond the API reference", async () => {
  assert.doesNotMatch(agent.searchAgentTool.description, UNDOCUMENTED);
  assert.doesNotMatch(agent.searchAgentTool.inputSchema.properties.tier.description, UNDOCUMENTED);
  for (const tier of ["low", "medium", "high", "auto"]) {
    scriptAgent({ post: [[200, { ...QUEUED, tier }]] });
    assert.doesNotMatch(textOf(await agent.handleSearchAgent({ query: "q", tier })), UNDOCUMENTED, tier);
    scriptAgent({ get: [[200, { ...running(), tier }]] });
    assert.doesNotMatch(textOf(await agent.handleSearchAgentResult({ task_id: TASK_ID })), UNDOCUMENTED, tier);
  }
});

test("bad arguments are refused before any request", async () => {
  const { validateArgs } = await import("../dist/validate.js");
  const schema = agent.searchAgentTool.inputSchema;
  assert.match(validateArgs(schema, { query: "" }) ?? "", /query/);
  assert.match(validateArgs(schema, { query: "q", tier: "ultra" }) ?? "", /tier/);
  assert.match(validateArgs(schema, { query: "q", response_format: { type: "xml" } }) ?? "", /type/);
  assert.equal(validateArgs(schema, { query: "q", tier: "high" }), null);
  const s = scriptAgent({ post: [[200, QUEUED]] });
  const out = await agent.handleSearchAgent({ query: "   " });
  assert.equal(out.isError, true);
  assert.equal(s.calls.length, 0);
});

test("a successful POST returns the task_id at once without polling", async () => {
  const s = scriptAgent({ post: [[200, { ...QUEUED, tier: "medium" }]], get: [[200, task()]] });
  const out = await agent.handleSearchAgent({ query: "q", tier: "medium" });
  assert.equal(s.gets().length, 0, "polled after submitting");
  assert.ok(!out.isError);
  const text = textOf(out);
  assert.match(text, new RegExp(`^Submitted · tier medium · task_id ${TASK_ID}`));
  assert.match(text, /Call search_agent_result with this task_id to get the answer/);
  assert.match(text, /Do not call search_agent again for the same question/);
});
