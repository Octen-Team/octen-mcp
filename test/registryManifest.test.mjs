/**
 * server.json is what the official MCP Registry publishes. The registry refuses
 * a version it already has, so the file has to move with package.json.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (dir, p) => JSON.parse(readFileSync(path.join(dir, p), "utf8"));
const write = (dir, p, d) => writeFileSync(path.join(dir, p), JSON.stringify(d, null, 2) + "\n");
const run = (dir, script) =>
  spawnSync(process.execPath, [path.join(dir, "scripts", script)], { encoding: "utf8" });

// The scripts resolve manifests relative to themselves, so a copy checks the copied files.
function copyRepo(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "octen-manifests-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, "assets"));
  for (const p of ["package.json", "server.json", "plugin.json", "mcp.json", ".mcp.json",
    ".claude-plugin", ".cursor-plugin", "scripts", "assets/logo.png"]) {
    cpSync(path.join(root, p), path.join(dir, p), { recursive: true });
  }
  return dir;
}

test("manifest check passes on the repository as committed", () => {
  const r = run(root, "check-plugin-manifests.mjs");
  assert.equal(r.status, 0, r.stderr);
});

const remoteMissing = /server\.json remotes do not include https:\/\/mcp\.octen\.ai\/mcp/;
for (const [what, mutate, expected] of [
  ["a different version", (s) => { s.version = "0.0.1"; }, /server\.json version is 0\.0\.1/],
  ["a different npm package version", (s) => { s.packages[0].version = "0.0.1"; },
    /server\.json npm package octen-mcp version is 0\.0\.1/],
  ["a renamed npm package", (s) => { s.packages[0].identifier = "octen-mcp-fork"; },
    /server\.json lists no npm package octen-mcp/],
  ["a different name", (s) => { s.name = "io.github.someone/octen-mcp"; },
    /server\.json name is io\.github\.someone\/octen-mcp/],
  ["a decorated remote URL", (s) => { s.remotes[0].url = "https://mcp.octen.ai/mcp?login"; }, remoteMissing],
  ["an SSE remote", (s) => { s.remotes[0].type = "sse"; }, remoteMissing],
  ["a 101-character description", (s) => { s.description = "x".repeat(101); },
    /server\.json description is 101 characters/],
  ["an empty description", (s) => { s.description = ""; }, /server\.json description is 0 characters/],
]) {
  test(`manifest check rejects server.json with ${what}`, (t) => {
    const dir = copyRepo(t);
    const s = read(dir, "server.json");
    mutate(s);
    write(dir, "server.json", s);
    const r = run(dir, "check-plugin-manifests.mjs");
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, expected);
  });
}

test("manifest check accepts a 100-character description", (t) => {
  const dir = copyRepo(t);
  const s = read(dir, "server.json");
  s.description = "x".repeat(100);
  write(dir, "server.json", s);
  const r = run(dir, "check-plugin-manifests.mjs");
  assert.equal(r.status, 0, r.stderr);
});

for (const [what, prepare, expected] of [
  ["a missing server.json", (dir) => rmSync(path.join(dir, "server.json")),
    /server\.json is missing or unparseable/],
  ["a server.json that is not an object", (dir) => writeFileSync(path.join(dir, "server.json"), "null\n"),
    /server\.json is not a JSON object/],
  ["a package.json without mcpName", (dir) => {
    const pkg = read(dir, "package.json");
    delete pkg.mcpName;
    write(dir, "package.json", pkg);
    const s = read(dir, "server.json");
    delete s.name;
    write(dir, "server.json", s);
  }, /package\.json has no mcpName/],
]) {
  test(`manifest check rejects ${what}`, (t) => {
    const dir = copyRepo(t);
    prepare(dir);
    const r = run(dir, "check-plugin-manifests.mjs");
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, expected);
  });
}

test("sync writes the package version into server.json", (t) => {
  const dir = copyRepo(t);
  const pkg = read(dir, "package.json");
  pkg.version = "9.9.9";
  write(dir, "package.json", pkg);

  const sync = run(dir, "sync-plugin-manifests.mjs");
  assert.equal(sync.status, 0, sync.stderr);
  const s = read(dir, "server.json");
  assert.equal(s.version, "9.9.9");
  assert.equal(s.packages[0].version, "9.9.9");
  const check = run(dir, "check-plugin-manifests.mjs");
  assert.equal(check.status, 0, check.stderr);
});
