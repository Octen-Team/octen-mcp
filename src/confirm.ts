/**
 * Confirmation tokens for monitor writes. A token proves a preview was shown
 * for exactly these arguments, this key and this tool, within 10 minutes. It
 * is signed, not stored, so any replica in any cluster can verify it.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { logEvent } from "./http.js";

const VERSION = 1;
const LIFETIME_SEC = 600;
const MIN_SECRET_BYTES = 32;
// version (1) + expiry seconds (4) + fingerprint (8) + issuer MAC (8) + call MAC (32)
const TOKEN_BYTES = 53;

let stdioSecret: Buffer | undefined;

/**
 * The signing secret: `OCTEN_MCP_CONFIRM_SECRET` (at least 32 bytes). Unset or
 * too short: stdio gets a per-process random secret, http gets null (writes off).
 */
export function confirmSecret(transport: "stdio" | "http"): Buffer | null {
  const raw = process.env.OCTEN_MCP_CONFIRM_SECRET;
  if (raw !== undefined && Buffer.byteLength(raw, "utf8") >= MIN_SECRET_BYTES) return Buffer.from(raw, "utf8");
  if (raw !== undefined) {
    logEvent("confirm_secret_too_short", { min_bytes: MIN_SECRET_BYTES },
      `OCTEN_MCP_CONFIRM_SECRET is shorter than ${MIN_SECRET_BYTES} bytes and is ignored`);
  }
  if (transport === "http") return null;
  stdioSecret ??= randomBytes(32);
  return stdioSecret;
}

/** JSON with keys sorted at every depth and `confirm_token` removed; array order kept. */
export function canonicalArgs(args: Record<string, unknown>): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])]));
    }
    return v;
  };
  const { confirm_token: _drop, ...rest } = args;
  return JSON.stringify(sort(rest));
}

/** 16 hex characters identifying a value; key order does not matter. */
export function fingerprintOf(value: unknown): string {
  const text = value && typeof value === "object" && !Array.isArray(value)
    ? canonicalArgs(value as Record<string, unknown>)
    : JSON.stringify(value);
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function mac(secret: Buffer, tool: string, args: Record<string, unknown>, apiKey: string, exp: number, fp: string): Buffer {
  return createHmac("sha256", secret)
    .update(`v${VERSION}|${tool}|${sha(canonicalArgs(args))}|${sha(apiKey)}|${exp}|${fp}`)
    .digest();
}

// Signs only what the token itself carries, so a token we issued for another
// call reads as "mismatch" rather than "forged".
function issuerMac(secret: Buffer, exp: number, fp: string): Buffer {
  return createHmac("sha256", secret).update(`issuer|v${VERSION}|${exp}|${fp}`).digest().subarray(0, 8);
}

export function issueToken(p: {
  secret: Buffer; tool: string; args: Record<string, unknown>; apiKey: string; fingerprint: string; now?: number;
}): { token: string; expiresAt: string } {
  if (!/^[0-9a-f]{16}$/.test(p.fingerprint)) throw new Error("fingerprint must be 16 hex characters");
  const exp = Math.floor((p.now ?? Date.now()) / 1000) + LIFETIME_SEC;
  const buf = Buffer.alloc(TOKEN_BYTES);
  buf.writeUInt8(VERSION, 0);
  buf.writeUInt32BE(exp, 1);
  Buffer.from(p.fingerprint, "hex").copy(buf, 5);
  issuerMac(p.secret, exp, p.fingerprint).copy(buf, 13);
  mac(p.secret, p.tool, p.args, p.apiKey, exp, p.fingerprint).copy(buf, 21);
  return { token: buf.toString("base64url"), expiresAt: new Date(exp * 1000).toISOString() };
}

export function verifyToken(p: {
  secret: Buffer; token: string; tool: string; args: Record<string, unknown>; apiKey: string; now?: number;
}): { ok: true; fingerprint: string; issuedAt: number } | { ok: false; reason: "malformed" | "signature" | "expired" | "mismatch" } {
  const buf = /^[A-Za-z0-9_-]+$/.test(p.token) ? Buffer.from(p.token, "base64url") : Buffer.alloc(0);
  if (buf.length !== TOKEN_BYTES || buf.readUInt8(0) !== VERSION) return { ok: false, reason: "malformed" };
  const exp = buf.readUInt32BE(1);
  const fp = buf.subarray(5, 13).toString("hex");
  if (!timingSafeEqual(buf.subarray(13, 21), issuerMac(p.secret, exp, fp))) return { ok: false, reason: "signature" };
  if (!timingSafeEqual(buf.subarray(21), mac(p.secret, p.tool, p.args, p.apiKey, exp, fp))) {
    return { ok: false, reason: "mismatch" };
  }
  if (Math.floor((p.now ?? Date.now()) / 1000) > exp) return { ok: false, reason: "expired" };
  return { ok: true, fingerprint: fp, issuedAt: (exp - LIFETIME_SEC) * 1000 };
}
