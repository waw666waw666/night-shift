import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCheck, createVerifiedFixer, parseCheckCommand } from "../src/verify.mjs";

const ws = () => mkdtempSync(join(tmpdir(), "ns-verify-"));

test("runCheck passes on exit 0 and reports failure tail on non-zero", async () => {
  const dir = ws();
  const ok = await runCheck({ command: [process.execPath, "-e", "console.log('all green')"], workspace: dir });
  assert.equal(ok.ok, true);
  assert.match(ok.detail, /all green/);
  const bad = await runCheck({ command: [process.execPath, "-e", "console.error('boom');process.exit(3)"], workspace: dir });
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /exit 3/);
  assert.match(bad.detail, /boom/);
});

test("verified fixer keeps patch when check passes", async () => {
  const dir = ws();
  writeFileSync(join(dir, "a.js"), "const x = 1;\n");
  const fixer = async () => { writeFileSync(join(dir, "a.js"), "const x = 2;\n"); return "patched a.js"; };
  const verified = createVerifiedFixer({ workspace: dir, fixer, command: [process.execPath, "-e", ""] });
  const detail = await verified({ key: "K1", component: "a.js" });
  assert.match(detail, /patched a\.js; check passed/);
  assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "const x = 2;\n");
});

test("verified fixer reverts patch byte-for-byte when check fails", async () => {
  const dir = ws();
  const original = "const x = 1; // ünïcode\n";
  writeFileSync(join(dir, "a.js"), original);
  const fixer = async () => { writeFileSync(join(dir, "a.js"), "broken(\n"); return "patched a.js"; };
  const verified = createVerifiedFixer({
    workspace: dir, fixer,
    command: [process.execPath, "-e", "console.error('SyntaxError');process.exit(1)"],
  });
  await assert.rejects(() => verified({ key: "K2", component: "a.js" }), /patch reverted, check failed/);
  assert.equal(readFileSync(join(dir, "a.js"), "utf8"), original);
});

test("declining fixer never runs the check", async () => {
  const dir = ws();
  writeFileSync(join(dir, "a.js"), "x\n");
  let checked = false;
  const verified = createVerifiedFixer({
    workspace: dir,
    fixer: async () => { throw new Error("model declined"); },
    command: ["whatever"],
    runCheckImpl: async () => { checked = true; return { ok: true, detail: "" }; },
  });
  await assert.rejects(() => verified({ key: "K3", component: "a.js" }), /model declined/);
  assert.equal(checked, false);
});

test("parseCheckCommand handles JSON argv, space-split, and rejects junk", () => {
  assert.deepEqual(parseCheckCommand('["npm","test"]'), ["npm", "test"]);
  assert.deepEqual(parseCheckCommand("npm  test"), ["npm", "test"]);
  assert.equal(parseCheckCommand(""), null);
  assert.throws(() => parseCheckCommand("[]"), /non-empty/);
  assert.throws(() => parseCheckCommand("[1]"), /non-empty/);
});

test("verified fixer reverts when item carries file instead of component", async () => {
  const dir = ws();
  writeFileSync(join(dir, "a.js"), "orig\n");
  const fixer = async () => { writeFileSync(join(dir, "a.js"), "broken\n"); return "patched a.js"; };
  const verified = createVerifiedFixer({
    workspace: dir, fixer,
    command: [process.execPath, "-e", "process.exit(1)"],
  });
  await assert.rejects(() => verified({ key: "K4", file: "a.js" }), /patch reverted/);
  assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "orig\n");
});

test("restore refuses to write through a symlink swapped in during the check", async () => {
  const dir = ws(); const outside = ws();
  writeFileSync(join(dir, "a.js"), "orig\n");
  writeFileSync(join(outside, "victim.txt"), "VICTIM\n");
  const verified = createVerifiedFixer({
    workspace: dir,
    fixer: async () => { writeFileSync(join(dir, "a.js"), "broken\n"); return "patched a.js"; },
    command: ["whatever"],
    runCheckImpl: async () => {
      rmSync(join(dir, "a.js"));
      symlinkSync(join(outside, "victim.txt"), join(dir, "a.js"));
      return { ok: false, detail: "check failed" };
    },
  });
  await assert.rejects(() => verified({ key: "K5", component: "a.js" }), /patch NOT reverted/);
  assert.equal(readFileSync(join(outside, "victim.txt"), "utf8"), "VICTIM\n");
});

test("check failure without a snapshot reports NOT reverted, not reverted", async () => {
  const dir = ws();
  writeFileSync(join(dir, "b.js"), "orig\n");
  // component points at a missing file, so no snapshot is taken; the
  // fixer still patches b.js. A failed check cannot restore anything,
  // so claiming "patch reverted" would leave a broken tree mislabelled.
  const verified = createVerifiedFixer({
    workspace: dir,
    fixer: async () => { writeFileSync(join(dir, "b.js"), "broken\n"); return "patched b.js"; },
    command: ["whatever"],
    runCheckImpl: async () => ({ ok: false, detail: "check failed" }),
  });
  await assert.rejects(() => verified({ key: "K6", component: "missing.js" }), /patch NOT reverted \(no pre-patch snapshot/);
  assert.equal(readFileSync(join(dir, "b.js"), "utf8"), "broken\n");
});
