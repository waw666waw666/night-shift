import { test } from "node:test";
import assert from "node:assert/strict";
import { handoverReport } from "../src/handover.mjs";

const row = (ts, kind, extra = {}) => ({ ts, kind, ...extra });
const T = h => `2026-12-20T${String(h).padStart(2, "0")}:00:00.000Z`;

test("full night: done, human, gate OK, qualifies, safe to merge", () => {
  const rows = [row(T(0), "shift-start")];
  for (let m = 0; m <= 360; m += 30) rows.push(row(new Date(Date.parse(T(0)) + m * 60000).toISOString(), "heartbeat"));
  rows.push(
    row(T(1), "item-start", { key: "A" }), row(T(1), "item-done", { key: "A", detail: "patched" }),
    row(T(2), "item-human", { key: "B", reason: "needs API key" }),
    row(T(6), "quality-gate", { status: "OK" }), row(T(6), "shift-end"),
  );
  const md = handoverReport(rows);
  assert.match(md, /Fixed overnight \(1\)/);
  assert.match(md, /A — patched/);
  assert.match(md, /B — needs API key/);
  assert.match(md, /QUALIFIES/);
  assert.match(md, /SAFE TO MERGE/);
});

test("pending item blocks merge and is named", () => {
  const rows = [
    row(T(0), "shift-start"), row(T(0), "item-start", { key: "C" }),
    row(T(1), "quality-gate", { status: "OK" }), row(T(1), "shift-end"),
  ];
  const md = handoverReport(rows);
  assert.match(md, /Still pending \(1\)/);
  assert.match(md, /DO NOT MERGE/);
  assert.match(md, /DOES NOT QUALIFY YET/);
});

test("gate ERROR blocks merge even with everything settled", () => {
  const rows = [
    row(T(0), "shift-start"), row(T(0), "item-start", { key: "A" }),
    row(T(1), "item-done", { key: "A" }),
    row(T(1), "quality-gate", { status: "ERROR" }), row(T(1), "shift-end"),
  ];
  assert.match(handoverReport(rows), /DO NOT MERGE \(gate ERROR\)/);
});

test("empty log renders without crashing", () => {
  const md = handoverReport([]);
  assert.match(md, /Fixed overnight \(0\)/);
  assert.match(md, /DO NOT MERGE/);
});

test("stray non-object log rows do not crash the handover", () => {
  const rows = [
    null, 42, "stray", ["array"],
    row(T(0), "shift-start"), row(T(0), "item-start", { key: "A" }),
    row(T(1), "item-done", { key: "A", detail: "patched" }),
    row(T(1), "quality-gate", { status: "OK" }), row(T(1), "shift-end"),
  ];
  const md = handoverReport(rows);
  assert.match(md, /Fixed overnight \(1\)/);
  assert.match(md, /A — patched/);
  assert.match(md, /SAFE TO MERGE/);
});

test("mid-shift page never says safe to merge, even gate OK and settled", () => {
  const rows = [
    row(T(0), "shift-start"), row(T(0), "item-start", { key: "A" }),
    row(T(1), "item-done", { key: "A", detail: "patched" }),
    row(T(1), "quality-gate", { status: "OK" }),
    // no shift-end: crew may still be writing to the branch
  ];
  const md = handoverReport(rows);
  assert.match(md, /DO NOT MERGE \(shift not ended\)/);
  assert.doesNotMatch(md, /SAFE TO MERGE/);
});

test("empty night has nothing to merge, even gate OK and ended", () => {
  const rows = [
    row(T(0), "shift-start"),
    row(T(1), "quality-gate", { status: "OK" }), row(T(1), "shift-end"),
  ];
  const md = handoverReport(rows);
  assert.match(md, /DO NOT MERGE \(nothing fixed overnight\)/);
  assert.doesNotMatch(md, /SAFE TO MERGE/);
});

test("reopened then re-settled item shows no stale detail or reason", () => {
  const rows = [
    row(T(0), "shift-start"),
    row(T(0), "item-start", { key: "A" }),
    row(T(1), "item-done", { key: "A", detail: "first patch" }),
    row(T(2), "item-start", { key: "A" }),
    row(T(3), "item-human", { key: "A" }),
    row(T(3), "item-start", { key: "B" }),
    row(T(4), "item-human", { key: "B", reason: "old blocker" }),
    row(T(5), "item-done", { key: "B" }),
    row(T(6), "quality-gate", { status: "OK" }), row(T(6), "shift-end"),
  ];
  const md = handoverReport(rows);
  assert.doesNotMatch(md, /first patch/);
  assert.doesNotMatch(md, /old blocker/);
  assert.match(md, /Needs a human \(1\)/);
  assert.match(md, /Fixed overnight \(1\)/);
});
