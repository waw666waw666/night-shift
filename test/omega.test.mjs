import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOmegaGovernedFixer, omegaCheckSpec } from "../src/omega.mjs";

const ws = () => mkdtempSync(join(tmpdir(), "ns-omega-"));

test("omegaCheckSpec uses node --check for JS and existence check otherwise", () => {
  assert.deepEqual(omegaCheckSpec("src/a.mjs", "x").args, ["--check", "src/a.mjs"]);
  assert.equal(omegaCheckSpec("README.md", "x").args[0], "-e");
  assert.deepEqual(omegaCheckSpec("README.md", "hello").files, { "README.md": "hello" });
});

test("passing receipt keeps patch and appends receipt id", async () => {
  const dir = ws();
  writeFileSync(join(dir, "a.mjs"), "export const x = 1;\n");
  let spec = null;
  const fixer = createOmegaGovernedFixer({
    workspace: dir,
    fixer: async () => { writeFileSync(join(dir, "a.mjs"), "export const x = 2;\n"); return "patched a.mjs"; },
    harnessFactory: async () => ({
      runGovernedCommand: async (s) => { spec = s; return { receipt: { id: "gtr_test1", status: "passed" } }; },
      stop: async () => {},
    }),
  });
  const detail = await fixer({ component: "a.mjs" });
  assert.match(detail, /omega receipt gtr_test1 passed/);
  assert.equal(spec.files["a.mjs"], "export const x = 2;\n");
  assert.equal(readFileSync(join(dir, "a.mjs"), "utf8"), "export const x = 2;\n");
  await fixer.stop();
});

test("failing receipt rolls patch back and throws", async () => {
  const dir = ws();
  writeFileSync(join(dir, "a.mjs"), "export const x = 1;\n");
  const fixer = createOmegaGovernedFixer({
    workspace: dir,
    fixer: async () => { writeFileSync(join(dir, "a.mjs"), "export const x = ;\n"); return "patched"; },
    harnessFactory: async () => ({
      runGovernedCommand: async () => ({ receipt: { id: "gtr_bad", status: "failed" } }),
      stop: async () => {},
    }),
  });
  await assert.rejects(() => fixer({ component: "a.mjs" }), /patch reverted, omega governed check failed/);
  assert.equal(readFileSync(join(dir, "a.mjs"), "utf8"), "export const x = 1;\n");
});

test("harness unavailable rolls back instead of trusting the patch", async () => {
  const dir = ws();
  writeFileSync(join(dir, "a.mjs"), "export const x = 1;\n");
  const fixer = createOmegaGovernedFixer({
    workspace: dir,
    fixer: async () => { writeFileSync(join(dir, "a.mjs"), "export const x = 2;\n"); return "patched"; },
    harnessFactory: async () => { throw new Error("sdk down"); },
  });
  await assert.rejects(() => fixer({ component: "a.mjs" }), /omega governed check unavailable: sdk down/);
  assert.equal(readFileSync(join(dir, "a.mjs"), "utf8"), "export const x = 1;\n");
});

test("declining fixer never starts the harness", async () => {
  const dir = ws();
  writeFileSync(join(dir, "a.mjs"), "export const x = 1;\n");
  let started = false;
  const fixer = createOmegaGovernedFixer({
    workspace: dir,
    fixer: async () => { throw new Error("declined"); },
    harnessFactory: async () => { started = true; throw new Error("no"); },
  });
  await assert.rejects(() => fixer({ component: "a.mjs" }), /declined/);
  assert.equal(started, false);
});

test("file-only item still runs the governed check and rolls back on failure", async () => {
  const dir = ws();
  writeFileSync(join(dir, "a.mjs"), "export const x = 1;\n");
  let harnessCalled = false;
  const fixer = createOmegaGovernedFixer({
    workspace: dir,
    fixer: async () => { writeFileSync(join(dir, "a.mjs"), "export const x = ;\n"); return "patched a.mjs"; },
    harnessFactory: async () => ({
      runGovernedCommand: async () => { harnessCalled = true; return { receipt: { id: "gtr_bad", status: "failed" } }; },
      stop: async () => {},
    }),
  });
  await assert.rejects(() => fixer({ file: "a.mjs" }), /patch reverted, omega governed check failed/);
  assert.equal(harnessCalled, true);
  assert.equal(readFileSync(join(dir, "a.mjs"), "utf8"), "export const x = 1;\n");
});
