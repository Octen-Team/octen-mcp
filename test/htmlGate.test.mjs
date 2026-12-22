/**
 * The per-process limit on extract calls with `include_html` over HTTP: one
 * at a time, held until that call's response has been written, because a
 * single response can carry up to 50 MiB of HTML.
 */
import test from "node:test";
import assert from "node:assert/strict";

process.env.OCTEN_API_KEY = process.env.OCTEN_API_KEY ?? "test-key";

const { handleExtract } = await import("../dist/extract.js");
const { _setFetchForTests } = await import("../dist/http.js");
const { _setHtmlGateTimingForTests, _htmlGateStateForTests } = await import("../dist/htmlGate.js");

const URLS = ["https://example.com"];
const OK = JSON.stringify({ code: 0, request_id: "r1", data: { results: [] } });
const textOf = (r) => r.content.map((c) => c.text).join("\n");

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

/**
 * Each fetch waits until the test releases it; `calls[i].reply(x)` answers call i.
 * A string is the body, an Error fails the body read, `{ fetchError }` fails the fetch itself.
 */
function gatedFetch() {
  const calls = [];
  _setFetchForTests(async (_url, init) => {
    const d = deferred();
    calls.push({ init, reply: d.resolve });
    const x = await d.promise;
    if (x?.fetchError) throw x.fetchError;
    const read = async () => { if (x instanceof Error) throw x; return x; };
    return { status: 200, headers: new Headers(), json: async () => JSON.parse(await read()), text: read };
  });
  return calls;
}

/** An HTTP ctx whose response "closes" when the test calls `close()`. */
function httpCtx(extra = {}) {
  const settled = deferred();
  let closes = 0;
  const closeResponse = () => { closes++; settled.resolve(); };
  return {
    ctx: { apiKey: "k", transport: "http", responseSettled: settled.promise, closeResponse, ...extra },
    close: settled.resolve,
    closedByServer: () => closes,
  };
}

const tick = () => new Promise((r) => setImmediate(r));
async function until(cond, what) {
  const deadline = Date.now() + 2_000;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1));
  assert.ok(cond(), `timed out waiting for ${what}`);
}

test.beforeEach(() => _setHtmlGateTimingForTests({ queueWaitMs: 5_000, progressEveryMs: 5_000, settleFallbackMs: 60_000 }));
test.afterEach(async () => {
  await until(() => !_htmlGateStateForTests().busy && _htmlGateStateForTests().waiting === 0, "the gate to drain");
});

test("a second include_html call is not sent until the first one's response has closed", async () => {
  const calls = gatedFetch();
  const a = httpCtx(), b = httpCtx();
  const pa = handleExtract({ urls: URLS, include_html: {} }, a.ctx);
  const pb = handleExtract({ urls: URLS, include_html: {} }, b.ctx);
  await until(() => calls.length === 1, "the first request");
  calls[0].reply(OK);
  assert.equal((await pa).isError, undefined);
  await tick(); await tick();
  assert.equal(calls.length, 1, "the second request went out before the first response closed");
  a.close();
  await until(() => calls.length === 2, "the second request");
  calls[1].reply(OK);
  assert.equal((await pb).isError, undefined);
  b.close();
});

test("sanitized HTML shares the slot with raw: the API caps both at 10 MB a page", async () => {
  for (const [first, second] of [[{}, { type: "sanitized" }], [{ type: "sanitized" }, {}]]) {
    const calls = gatedFetch();
    const a = httpCtx(), b = httpCtx();
    const pa = handleExtract({ urls: URLS, include_html: first }, a.ctx);
    const pb = handleExtract({ urls: URLS, include_html: second }, b.ctx);
    await until(() => calls.length === 1 && _htmlGateStateForTests().waiting === 1, "one sent and one queued");
    calls[0].reply(OK); await pa; a.close();
    await until(() => calls.length === 2, "the queued request");
    calls[1].reply(OK); await pb; b.close();
  }
});

test("include_brand on its own neither waits for the slot nor is held to one URL", async () => {
  const calls = gatedFetch();
  const a = httpCtx();
  const held = handleExtract({ urls: URLS, include_html: {} }, a.ctx);
  await until(() => calls.length === 1, "the held request");
  const brand = handleExtract({ urls: ["https://a.example", "https://b.example"], include_brand: true }, httpCtx().ctx);
  await until(() => calls.length === 2, "the brand request");
  assert.deepEqual(JSON.parse(calls[1].init.body).include_brand, {});
  calls[1].reply(OK);
  assert.equal((await brand).isError, undefined);
  calls[0].reply(OK); await held; a.close();
});

test("calls without include_html, and stdio calls, never wait", async () => {
  const calls = gatedFetch();
  const a = httpCtx();
  const pa = handleExtract({ urls: URLS, include_html: {} }, a.ctx);
  await until(() => calls.length === 1, "the held request");
  const plain = handleExtract({ urls: URLS }, httpCtx().ctx);
  const stdio = handleExtract({ urls: URLS, include_html: {} }, { apiKey: "k", transport: "stdio" });
  await until(() => calls.length === 3, "the unguarded requests");
  calls[1].reply(OK); calls[2].reply(OK);
  await plain; await stdio;
  calls[0].reply(OK); await pa; a.close();
});

// One 10 MB page already adds about 300 MB at peak; several can exhaust the heap (live test record, 2026-12-15).
test("over HTTP, include_html takes one URL per call; stdio and calls without it are not limited", { timeout: 10_000 }, async () => {
  const calls = gatedFetch();
  const two = ["https://a.example", "https://b.example"];
  for (const include_html of [{}, { type: "sanitized" }]) {
    const out = await handleExtract({ urls: two, include_html }, httpCtx().ctx);
    assert.equal(out.isError, true);
    assert.equal(textOf(out), "On this server, `include_html` takes one URL per call (got 2): call extract once per URL to get each page's HTML.");
  }
  assert.equal(calls.length, 0, "the refused call must not reach the API");
  assert.equal(_htmlGateStateForTests().busy, false, "the refused call must not take the slot");
  const plain = handleExtract({ urls: two }, httpCtx().ctx);
  const stdio = handleExtract({ urls: two, include_html: {} }, { apiKey: "k", transport: "stdio" });
  await until(() => calls.length === 2, "the unlimited requests");
  calls[0].reply(OK); calls[1].reply(OK);
  assert.equal((await plain).isError, undefined);
  assert.equal((await stdio).isError, undefined);
});

test("a queued call that is cancelled leaves the queue without sending", async () => {
  const calls = gatedFetch();
  const a = httpCtx();
  const pa = handleExtract({ urls: URLS, include_html: {} }, a.ctx);
  await until(() => calls.length === 1, "the held request");
  const ac = new AbortController();
  const pb = handleExtract({ urls: URLS, include_html: {} }, httpCtx({ signal: ac.signal }).ctx);
  await until(() => _htmlGateStateForTests().waiting === 1, "the queued call");
  ac.abort();
  const out = await pb;
  assert.equal(out.isError, true);
  assert.equal(_htmlGateStateForTests().waiting, 0);
  calls[0].reply(OK); await pa; a.close();
  await tick();
  assert.equal(calls.length, 1, "the cancelled call was sent anyway");
});

test("an already-cancelled call returns at once, without sending or taking the slot", async () => {
  const calls = gatedFetch();
  const ac = new AbortController();
  ac.abort();
  const out = await handleExtract({ urls: URLS, include_html: {} }, httpCtx({ signal: ac.signal }).ctx);
  assert.equal(out.isError, true);
  assert.equal(calls.length, 0);
  assert.equal(_htmlGateStateForTests().busy, false);
});

test("a call that waits too long gets a retry message and is not sent", async () => {
  _setHtmlGateTimingForTests({ queueWaitMs: 30, progressEveryMs: 5_000, settleFallbackMs: 60_000 });
  const calls = gatedFetch();
  const a = httpCtx();
  const pa = handleExtract({ urls: URLS, include_html: {} }, a.ctx);
  await until(() => calls.length === 1, "the held request");
  const out = await handleExtract({ urls: URLS, include_html: {} }, httpCtx().ctx);
  assert.equal(out.isError, true);
  assert.equal(textOf(out), "Another extract call with include_html is in progress on this server. Retry in a few seconds.");
  assert.equal(calls.length, 1);
  calls[0].reply(OK); await pa; a.close();
});

test("a queued call with a progress token is told it is waiting", async () => {
  _setHtmlGateTimingForTests({ queueWaitMs: 5_000, progressEveryMs: 10, settleFallbackMs: 60_000 });
  const calls = gatedFetch();
  const a = httpCtx();
  const pa = handleExtract({ urls: URLS, include_html: {} }, a.ctx);
  await until(() => calls.length === 1, "the held request");
  const progress = [];
  const b = httpCtx({ sendProgress: async (p, m) => { progress.push([p, m]); } });
  const pb = handleExtract({ urls: URLS, include_html: {} }, b.ctx);
  await until(() => progress.length >= 2, "two progress notifications");
  assert.ok(progress[1][0] > progress[0][0], "progress must increase");
  assert.match(progress[0][1], /waiting/i);
  calls[0].reply(OK); await pa; a.close();
  await until(() => calls.length === 2, "the second request");
  calls[1].reply(OK); await pb; b.close();
});

test("a cancelled waiter is skipped and the slot goes to the next one", async () => {
  const calls = gatedFetch();
  const a = httpCtx();
  const pa = handleExtract({ urls: URLS, include_html: {} }, a.ctx);
  await until(() => calls.length === 1, "the held request");
  const ac = new AbortController();
  const pb = handleExtract({ urls: URLS, include_html: {} }, httpCtx({ signal: ac.signal }).ctx);
  const c = httpCtx();
  const pc = handleExtract({ urls: URLS, include_html: {} }, c.ctx);
  await until(() => _htmlGateStateForTests().waiting === 2, "two queued calls");
  ac.abort();
  assert.equal((await pb).isError, true);
  calls[0].reply(OK); await pa; a.close();
  await until(() => calls.length === 2, "the third call's request");
  calls[1].reply(OK); await pc; c.close();
});

test("every way out after the slot is taken gives it back once the response closes", async () => {
  const exits = [
    ["upstream error code", '{"code": 1001, "msg": "bad", "request_id": "r"}', {}],
    ["non-JSON body", "<html>oops</html>", {}],
    ["body read failure", Object.assign(new TypeError("terminated"), { cause: { code: "ECONNRESET" } }), {}],
    ["not an Octen body (json output)", '{"ok": true}', { output: "json" }],
    ["formatter throws on a malformed body", JSON.stringify({ code: 0, request_id: "r", data: { results: {} } }), {}],
  ];
  for (const [what, reply, extra] of exits) {
    const calls = gatedFetch();
    const a = httpCtx(extra);
    const pa = handleExtract({ urls: URLS, include_html: {} }, a.ctx).catch((e) => e);
    await until(() => calls.length === 1, `${what}: the request`);
    calls[0].reply(reply);
    await pa;
    assert.equal(_htmlGateStateForTests().busy, true, `${what}: released before the response closed`);
    a.close();
    await until(() => !_htmlGateStateForTests().busy, `${what}: the slot to be released`);
  }
});

test("argument and key errors never take the slot", async () => {
  const calls = gatedFetch();
  for (const [args, ctx] of [
    [{ urls: [], include_html: {} }, httpCtx().ctx],
    [{ urls: URLS, include_html: { type: "x" } }, httpCtx().ctx],
    [{ urls: URLS, include_html: {}, include_links: { max_links: 0 } }, httpCtx().ctx],
    [{ urls: URLS, include_html: {}, include_brand: {} }, httpCtx().ctx],
    [{ urls: URLS, include_html: {} }, { ...httpCtx().ctx, apiKey: undefined }],
  ]) {
    const out = await handleExtract(args, ctx);
    assert.equal(out.isError, true);
    assert.equal(_htmlGateStateForTests().busy, false, JSON.stringify(args));
  }
  assert.equal(calls.length, 0);
});

test("cancelling the call that holds the slot aborts its request", async () => {
  const calls = gatedFetch();
  const ac = new AbortController();
  const a = httpCtx({ signal: ac.signal });
  const pa = handleExtract({ urls: URLS, include_html: {} }, a.ctx).catch((e) => e);
  await until(() => calls.length === 1, "the request");
  assert.equal(calls[0].init.signal.aborted, false);
  ac.abort();
  assert.equal(calls[0].init.signal.aborted, true, "the client's cancel did not reach the request");
  calls[0].reply({ fetchError: Object.assign(new Error("aborted"), { name: "AbortError" }) });
  await pa; a.close();
});

test("the slot is released by the fallback timer if the response never reports closing", async () => {
  _setHtmlGateTimingForTests({ queueWaitMs: 5_000, progressEveryMs: 5_000, settleFallbackMs: 20 });
  const calls = gatedFetch();
  const a = httpCtx();
  const pa = handleExtract({ urls: URLS, include_html: {} }, a.ctx);
  await until(() => calls.length === 1, "the request");
  calls[0].reply(OK); await pa;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(_htmlGateStateForTests().busy, false);
  assert.equal(a.closedByServer(), 1, "the stalled response must be closed before the slot moves on");
});

test("the server passes the response's close hook through to extract", async () => {
  _setHtmlGateTimingForTests({ queueWaitMs: 5_000, progressEveryMs: 5_000, settleFallbackMs: 20 });
  const { createOctenServer } = await import("../dist/server.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const calls = gatedFetch();
  let closes = 0;
  const settled = deferred();
  const server = createOctenServer({
    getApiKey: () => "k", transport: "http", responseSettled: settled.promise,
    closeResponse: () => { closes++; settled.resolve(); },
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "0" });
  await Promise.all([server.connect(st), client.connect(ct)]);
  const pr = client.callTool({ name: "extract", arguments: { urls: URLS, include_html: {} } });
  await until(() => calls.length === 1, "the request");
  calls[0].reply(OK); await pr;
  await until(() => closes === 1, "the fallback to close the response");
  await client.close(); await server.close();
});

test("a response that closes normally is not closed by the server", async () => {
  const calls = gatedFetch();
  const a = httpCtx();
  const pa = handleExtract({ urls: URLS, include_html: {} }, a.ctx);
  await until(() => calls.length === 1, "the request");
  calls[0].reply(OK); await pa;
  a.close(); await tick(); await tick();
  assert.equal(_htmlGateStateForTests().busy, false);
  assert.equal(a.closedByServer(), 0);
});

test("closing the response more than once, or after the fallback, releases only once", async () => {
  _setHtmlGateTimingForTests({ queueWaitMs: 5_000, progressEveryMs: 5_000, settleFallbackMs: 20 });
  const calls = gatedFetch();
  const a = httpCtx();
  const pa = handleExtract({ urls: URLS, include_html: {} }, a.ctx);
  await until(() => calls.length === 1, "the first request");
  calls[0].reply(OK); await pa;
  await new Promise((r) => setTimeout(r, 40));
  const b = httpCtx();
  const pb = handleExtract({ urls: URLS, include_html: {} }, b.ctx);
  await until(() => calls.length === 2, "the second request");
  a.close(); await tick(); await tick();
  const c = httpCtx();
  const pc = handleExtract({ urls: URLS, include_html: {} }, c.ctx);
  await tick(); await tick();
  assert.equal(calls.length, 2, "a stale release from the first call let a third run beside the second");
  calls[1].reply(OK); await pb; b.close();
  await until(() => calls.length === 3, "the third request");
  calls[2].reply(OK); await pc; c.close();
});

// ---- end to end over the HTTP entry ------------------------------------------

const http = await import("node:http");
const { startHttp, rpc } = await import("./helpers.mjs");

test("HTTP: two concurrent include_html calls reach the API one after the other", async () => {
  const held = [];
  const up = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => held.push(() => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 0, request_id: "r", data: { results: [
        { url: "https://example.com", status: "success", full_content: "b", html: { content: "<p>x</p>" } },
      ] } }));
    }));
  });
  await new Promise((r) => up.listen(0, r));
  const srv = await startHttp({ OCTEN_API_URL: `http://127.0.0.1:${up.address().port}` });
  const callExtract = (id) => rpc(srv.port, { jsonrpc: "2.0", id, method: "tools/call",
    params: { name: "extract", arguments: { urls: URLS, include_html: {} } } }, { "x-api-key": "k" });
  try {
    const first = callExtract(1);
    const second = callExtract(2);
    await until(() => held.length === 1, "the first upstream request");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(held.length, 1, "both calls reached the API at once");
    held[0]();
    assert.match((await first).msg.result.content[0].text, /### HTML \(8 characters\)/);
    await until(() => held.length === 2, "the second upstream request");
    held[1]();
    assert.match((await second).msg.result.content[0].text, /### HTML/);
  } finally { srv.stop(); up.close(); }
});

test("HTTP: the slot stays held while a slow client is still reading a large response", async () => {
  let arrivals = 0;
  const big = JSON.stringify({ code: 0, request_id: "r", data: { results: [
    { url: "https://example.com", status: "success", full_content: "b", html: { content: "<p>x</p>".repeat(4_000_000) } },
  ] } });
  const up = http.createServer((req, res) => {
    arrivals++;
    req.resume();
    req.on("end", () => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(big); });
  });
  await new Promise((r) => up.listen(0, r));
  const srv = await startHttp({ OCTEN_API_URL: `http://127.0.0.1:${up.address().port}` });
  const payload = (id) => JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call",
    params: { name: "extract", arguments: { urls: URLS, include_html: {} } } });
  try {
    // A client that takes the headers and then stops reading, so the response cannot finish.
    const slow = await new Promise((resolve, reject) => {
      const req = http.request({ port: srv.port, path: "/mcp", method: "POST", agent: false, headers: {
        "Content-Type": "application/json", Accept: "application/json, text/event-stream", "x-api-key": "k" } },
      (res) => { res.pause(); resolve(res); });
      req.on("error", reject);
      req.end(payload(1));
    });
    await until(() => arrivals === 1, "the first upstream request");
    const second = rpc(srv.port, JSON.parse(payload(2)), { "x-api-key": "k" });
    await new Promise((r) => setTimeout(r, 1_000));
    assert.equal(arrivals, 1, "the second call went out while the first response was still being written");
    slow.resume();
    slow.on("data", () => {});
    await until(() => arrivals === 2, "the second upstream request");
    assert.match((await second).msg.result.content[0].text, /### HTML \(32000000 characters\)/);
  } finally { srv.stop(); up.close(); }
});
