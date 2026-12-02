/**
 * Confirmation tokens: signed, bound to tool + arguments + key, 10 minutes,
 * short enough for an agent to copy without truncating.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";

const { issueToken, verifyToken, canonicalArgs, confirmSecret } = await import("../dist/confirm.js");

const secret = randomBytes(32);
const base = { secret, tool: "monitor_delete", args: { id: "mon_1" }, apiKey: "key-a", fingerprint: "0123456789abcdef", now: 1_000_000_000_000 };
const verify = (over = {}, token) =>
  verifyToken({ secret, tool: base.tool, args: base.args, apiKey: base.apiKey, now: base.now + 1000, ...over, token });

test("a token verifies with the same inputs and returns its fingerprint", () => {
  const { token } = issueToken(base);
  const v = verify({}, token);
  assert.equal(v.ok, true);
  assert.equal(v.fingerprint, "0123456789abcdef");
  assert.equal(v.issuedAt, base.now);
});

test("key order does not matter", () => {
  const { token } = issueToken({ ...base, tool: "monitor_update", args: { b: 1, a: { d: 2, c: 3 } } });
  assert.equal(verify({ tool: "monitor_update", args: { a: { c: 3, d: 2 }, b: 1 } }, token).ok, true);
});

test("an omitted field and the same field at its default value are different arguments", () => {
  const { token } = issueToken({ ...base, tool: "monitor_create", args: { schedule: { interval: "1h" } } });
  assert.deepEqual(verify({ tool: "monitor_create", args: { schedule: {} } }, token), { ok: false, reason: "mismatch" });
});

test("confirm_token itself is not part of the signed arguments", () => {
  const { token } = issueToken(base);
  assert.equal(verify({ args: { ...base.args, confirm_token: token } }, token).ok, true);
});

test("another tool, another key, or a changed value does not verify", () => {
  const { token } = issueToken(base);
  assert.equal(verify({ tool: "monitor_update" }, token).reason, "mismatch");
  assert.equal(verify({ apiKey: "key-b" }, token).reason, "mismatch");
  assert.equal(verify({ args: { id: "mon_2" } }, token).reason, "mismatch");
});

test("a token signed with another secret, or a truncated one, is refused", () => {
  const { token } = issueToken({ ...base, secret: randomBytes(32) });
  assert.equal(verify({}, token).reason, "signature");
  const good = issueToken(base).token;
  assert.equal(verify({}, good.slice(0, 20)).reason, "malformed");
});

test("a token expires after 10 minutes", () => {
  const { token, expiresAt } = issueToken(base);
  assert.equal(new Date(expiresAt).getTime(), base.now + 600_000);
  assert.equal(verify({ now: base.now + 600_000 }, token).ok, true);
  assert.equal(verify({ now: base.now + 601_000 }, token).reason, "expired");
});

test("a token is at most 256 base64url characters", () => {
  const { token } = issueToken({ ...base, args: { id: "x".repeat(500) }, fingerprint: "f".repeat(16) });
  assert.ok(token.length <= 256, `length ${token.length}`);
  assert.match(token, /^[A-Za-z0-9_-]+$/);
});

test("canonicalArgs sorts keys at every depth and keeps array order", () => {
  assert.equal(canonicalArgs({ b: [2, 1], a: { y: 1, x: 2 }, confirm_token: "t" }), '{"a":{"x":2,"y":1},"b":[2,1]}');
});

test("confirmSecret: http needs a 32-byte env value; stdio falls back to a random one", () => {
  const saved = process.env.OCTEN_MCP_CONFIRM_SECRET;
  try {
    delete process.env.OCTEN_MCP_CONFIRM_SECRET;
    assert.equal(confirmSecret("http"), null);
    assert.equal(confirmSecret("stdio").length, 32);
    process.env.OCTEN_MCP_CONFIRM_SECRET = "too-short";
    assert.equal(confirmSecret("http"), null);
    process.env.OCTEN_MCP_CONFIRM_SECRET = "a".repeat(32);
    assert.equal(confirmSecret("http").length, 32);
  } finally {
    if (saved === undefined) delete process.env.OCTEN_MCP_CONFIRM_SECRET;
    else process.env.OCTEN_MCP_CONFIRM_SECRET = saved;
  }
});

test("fingerprintOf gives 16 hex characters and is stable", async () => {
  const { fingerprintOf } = await import("../dist/confirm.js");
  assert.match(fingerprintOf({ b: 1, a: 2 }), /^[0-9a-f]{16}$/);
  assert.equal(fingerprintOf({ b: 1, a: 2 }), fingerprintOf({ a: 2, b: 1 }));
  assert.notEqual(fingerprintOf({ a: 1 }), fingerprintOf({ a: 2 }));
});
