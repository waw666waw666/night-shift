import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runShift } from "../src/runner.mjs";

const issues = [
  { key: "A", type: "CODE_SMELL", severity: "MINOR", effort: "10min", status: "OPEN" },
  { key: "B", type: "VULNERABILITY", severity: "MINOR", effort: "10min", status: "OPEN" },
  { key: "C", type: "BUG", severity: "MAJOR", effort: "30min", status: "OPEN" },
];
const logPath = () => join(mkdtempSync(join(tmpdir(), "ns-")), "shift.jsonl");

test("fixes safe items, routes security to human, merges only on green gate", async () => {
  const r = await runShift({ issues, qualityGate: "OK", logPath: logPath(), fixer: async i => `patched ${i.key}` });
  assert.equal(r.fixed, 2);
  assert.equal(r.decision.merge, true);
  assert.deepEqual(r.state.human, ["B"]);
  assert.match(r.report, /waiting for human: 1/);
});

test("red gate holds merge even after fixes", async () => {
  const r = await runShift({ issues, qualityGate: "ERROR", logPath: logPath(), fixer: async () => "ok" });
  assert.equal(r.decision.merge, false);
});

test("restart is idempotent: settled items never redone", async () => {
  const p = logPath(); let calls = 0;
  await runShift({ issues, qualityGate: "OK", logPath: p, fixer: async () => { calls++; return "ok"; } });
  const r2 = await runShift({ issues, qualityGate: "OK", logPath: p, fixer: async () => { calls++; return "ok"; } });
  assert.equal(calls, 2);
  assert.equal(r2.skipped, 2);
  assert.equal(r2.state.starts, 2);
});

test("fixer failure routes to human, shift survives", async () => {
  const r = await runShift({ issues, qualityGate: "OK", logPath: logPath(),
    fixer: async i => { if (i.key === "A") throw new Error("patch conflict"); return "ok"; } });
  assert.equal(r.fixed, 1);
  assert.ok(r.state.human.includes("A"));
});

test("malformed issues payload leaves no dangling shift-start row", async () => {
  const p = logPath();
  await assert.rejects(runShift({ issues: { errors: [] }, qualityGate: "OK", logPath: p }), /needs an array/);
  const { existsSync, readFileSync } = await import("node:fs");
  assert.equal(existsSync(p) ? readFileSync(p, "utf8").trim() : "", "");
});

test("padded or blank gate normalized: runner verdict matches logged gate", async () => {
  const r = await runShift({ issues, qualityGate: " OK ", logPath: logPath(), fixer: async () => "ok" });
  assert.equal(r.decision.merge, true);
  assert.equal(r.state.gate, "OK");
  assert.match(r.report, /Quality gate: OK/);
  const r2 = await runShift({ issues, qualityGate: "  ", logPath: logPath(), fixer: async () => "ok" });
  assert.equal(r2.decision.merge, false);
  assert.equal(r2.state.gate, "UNKNOWN");
});
