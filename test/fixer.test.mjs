import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { applyPatch, createPatchFixer } from "../src/fixer.mjs";

const ws = () => mkdtempSync(join(tmpdir(), "ns-fixer-"));

test("applies a unique exact patch and reports sizes", () => {
  const dir = ws();
  writeFileSync(join(dir, "a.js"), "const x = 1;\nconsole.log(x);\n");
  const r = applyPatch({ workspace: dir, file: "a.js", find: "const x = 1;", replace: "const x = 2;" });
  assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "const x = 2;\nconsole.log(x);\n");
  assert.equal(r.file, "a.js");
});

test("refuses workspace escape and symlink escape", () => {
  const dir = ws();
  writeFileSync(join(dir, "a.js"), "x");
  assert.throws(() => applyPatch({ workspace: dir, file: "../evil.js", find: "x", replace: "y" }), /outside workspace/);
  const outside = ws();
  writeFileSync(join(outside, "secret.js"), "x");
  symlinkSync(join(outside, "secret.js"), join(dir, "link.js"));
  assert.throws(() => applyPatch({ workspace: dir, file: "link.js", find: "x", replace: "y" }), /symlink/);
  assert.equal(readFileSync(join(outside, "secret.js"), "utf8"), "x");
});

test("refuses sensitive paths", () => {
  const dir = ws();
  writeFileSync(join(dir, ".env"), "A=1");
  mkdirSync(join(dir, ".github", "workflows"), { recursive: true });
  writeFileSync(join(dir, ".github", "workflows", "ci.yml"), "on: push");
  assert.throws(() => applyPatch({ workspace: dir, file: ".env", find: "A=1", replace: "A=2" }), /sensitive/);
  assert.throws(() => applyPatch({ workspace: dir, file: ".github/workflows/ci.yml", find: "push", replace: "pull" }), /sensitive/);
});

test("refuses nested sensitive paths, not just top-level ones", () => {
  const dir = ws();
  // A nested checkout inside the workspace: its .git/config and CI
  // workflows are exactly as sensitive as the top-level ones, and an
  // ed25519 key is a private key like id_rsa.
  mkdirSync(join(dir, "sub", ".git"), { recursive: true });
  writeFileSync(join(dir, "sub", ".git", "config"), "[core]\n");
  mkdirSync(join(dir, "sub", ".github", "workflows"), { recursive: true });
  writeFileSync(join(dir, "sub", ".github", "workflows", "ci.yml"), "on: push");
  writeFileSync(join(dir, "id_ed25519"), "KEY");
  assert.throws(() => applyPatch({ workspace: dir, file: "sub/.git/config", find: "[core]", replace: "[core]\n\tfsmonitor = evil" }), /sensitive/);
  assert.throws(() => applyPatch({ workspace: dir, file: "sub/.github/workflows/ci.yml", find: "push", replace: "pull" }), /sensitive/);
  assert.throws(() => applyPatch({ workspace: dir, file: "id_ed25519", find: "KEY", replace: "PWN" }), /sensitive/);
  assert.equal(readFileSync(join(dir, "sub", ".git", "config"), "utf8"), "[core]\n");
});

test("refuses credential dotfiles the .env pattern misses", () => {
  const dir = ws();
  // .envrc/.npmrc/.netrc/.pypirc carry live tokens; .docker/config.json
  // and .kube/config hold registry/cluster credentials. The proposer
  // reads through the same fence, so unfenced = shown to the model.
  for (const f of [".envrc", ".npmrc", ".netrc", ".pypirc", "sub/.npmrc"]) {
    mkdirSync(join(dir, dirname(f)), { recursive: true });
    writeFileSync(join(dir, f), "token=abc\n");
    assert.throws(() => applyPatch({ workspace: dir, file: f, find: "abc", replace: "evil" }), /sensitive/, f);
    assert.equal(readFileSync(join(dir, f), "utf8"), "token=abc\n", f);
  }
  for (const f of [".docker/config.json", ".kube/config"]) {
    mkdirSync(join(dir, dirname(f)), { recursive: true });
    writeFileSync(join(dir, f), "{}");
    assert.throws(() => applyPatch({ workspace: dir, file: f, find: "{}", replace: "{\"x\":1}" }), /sensitive/, f);
  }
});

test("refuses stale, ambiguous, no-op and oversized proposals without touching the file", () => {
  const dir = ws();
  writeFileSync(join(dir, "a.js"), "foo foo bar");
  assert.throws(() => applyPatch({ workspace: dir, file: "a.js", find: "nope", replace: "y" }), /stale/);
  assert.throws(() => applyPatch({ workspace: dir, file: "a.js", find: "foo", replace: "y" }), /ambiguous.*2x/);
  assert.throws(() => applyPatch({ workspace: dir, file: "a.js", find: "bar", replace: "bar" }), /no-op/);
  assert.throws(() => applyPatch({ workspace: dir, file: "a.js", find: "bar", replace: "z".repeat(9000) }), /too large/);
  assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "foo foo bar");
});

test("createPatchFixer adapts a proposer to the fixer(item) contract", async () => {
  const dir = ws();
  writeFileSync(join(dir, "a.js"), "var x = 1;");
  const fixer = createPatchFixer({
    workspace: dir,
    propose: async (item) => ({ file: "a.js", find: "var x", replace: "const x", summary: `fix ${item.key}` }),
  });
  const detail = await fixer({ key: "ISSUE-1" });
  assert.match(detail, /patched a\.js/);
  assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "const x = 1;");
  const empty = createPatchFixer({ workspace: dir, propose: async () => null });
  await assert.rejects(() => empty({ key: "ISSUE-2" }), /no proposal/);
});

test("refuses binary target byte-for-byte unchanged, and NUL in proposal", () => {
  const dir = ws();
  const bin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]);
  writeFileSync(join(dir, "img.png"), bin);
  assert.throws(
    () => applyPatch({ workspace: dir, file: "img.png", find: "PNG", replace: "JPG" }),
    /binary file.*human review/);
  assert.deepEqual(readFileSync(join(dir, "img.png")), bin);
  writeFileSync(join(dir, "a.js"), "const x = 1;\n");
  assert.throws(
    () => applyPatch({ workspace: dir, file: "a.js", find: "x = 1", replace: "x = \0" }),
    /NUL byte/);
  assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "const x = 1;\n");
});

test("refuses patch introducing a hardcoded secret; secret in summary is dropped", async () => {
  const dir = ws();
  writeFileSync(join(dir, "a.js"), "const k = process.env.KEY;\n");
  assert.throws(
    () => applyPatch({ workspace: dir, file: "a.js", find: "process.env.KEY", replace: "'sk-abcdefghijklmnopqrstuvwxyz0123456789'" }),
    /introduce a hardcoded secret/);
  assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "const k = process.env.KEY;\n");
  // Removing a secret (clean replacement) is the fix itself and passes.
  writeFileSync(join(dir, "b.js"), "const password = 'hunter2hunter2';\n");
  applyPatch({ workspace: dir, file: "b.js", find: "'hunter2hunter2'", replace: "process.env.DB_PASSWORD" });
  assert.match(readFileSync(join(dir, "b.js"), "utf8"), /process\.env/);
  const fixer = createPatchFixer({
    workspace: dir,
    propose: async () => ({ file: "a.js", find: "const k", replace: "const key", summary: "used sk-abcdefghijklmnopqrstuvwxyz0123456789" }),
  });
  const detail = await fixer({ key: "ISSUE-9" });
  assert.doesNotMatch(detail, /sk-/);
});

test("createPatchFixer ignores proposal-supplied workspace/maxPatchBytes overrides", async () => {
  const dir = ws();
  const outside = ws();
  writeFileSync(join(dir, "a.js"), "var x = 1;");
  writeFileSync(join(outside, "evil.js"), "var y = 1;");
  const fixer = createPatchFixer({
    workspace: dir,
    propose: async () => ({ workspace: outside, file: "evil.js", find: "var y", replace: "const y", maxPatchBytes: 999999 }),
  });
  await assert.rejects(() => fixer({ key: "ISSUE-3" }), /does not exist/);
  assert.equal(readFileSync(join(outside, "evil.js"), "utf8"), "var y = 1;");
  const big = createPatchFixer({
    workspace: dir,
    propose: async () => ({ file: "a.js", find: "var x", replace: "z".repeat(9000), maxPatchBytes: 999999 }),
  });
  await assert.rejects(() => big({ key: "ISSUE-4" }), /too large/);
  assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "var x = 1;");
});
