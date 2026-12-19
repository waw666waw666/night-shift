import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyEvidence, evidenceReport } from "../src/evidence.mjs";

const T0 = Date.parse("2026-12-18T00:00:00Z");
const row = (min, kind, extra = {}) => ({ ts: new Date(T0 + min * 60000).toISOString(), kind, ...extra });
function fullRun(gapAt = null) {
  const rows = [row(0, "shift-start"), row(1, "item-start", { key: "A" }), row(2, "item-done", { key: "A" })];
  for (let m = 15; m <= 360; m += 15) if (m !== gapAt) rows.push(row(m, "heartbeat"));
  rows.push(row(361, "quality-gate", { status: "OK" }), row(362, "shift-end"));
  return rows;
}

test("6h covered run qualifies", () => {
  const v = verifyEvidence(fullRun());
  assert.equal(v.ok, true);
  assert.match(evidenceReport(v), /QUALIFIES/);
});

test("long silent gap fails coverage even with 6h span", () => {
  const rows = fullRun().filter(r => !(r.kind === "heartbeat" && Date.parse(r.ts) > T0 + 60 * 60000 && Date.parse(r.ts) < T0 + 180 * 60000));
  const v = verifyEvidence(rows);
  assert.equal(v.checks.span, true);
  assert.equal(v.checks.coverage, false);
  assert.equal(v.ok, false);
});

test("unsettled item and missing gate fail", () => {
  const rows = [row(0, "shift-start"), row(1, "item-start", { key: "B" })];
  for (let m = 15; m <= 360; m += 15) rows.push(row(m, "heartbeat"));
  rows.push(row(362, "shift-end"));
  const v = verifyEvidence(rows);
  assert.equal(v.checks.settled, false);
  assert.equal(v.checks.gateRecorded, false);
  assert.deepEqual(v.pending, ["B"]);
});

test("second start counts as recovery proof", () => {
  const rows = fullRun();
  rows.splice(3, 0, row(3, "shift-start"));
  const v = verifyEvidence(rows);
  assert.equal(v.recovered, true);
  assert.equal(v.ok, true);
});

test("bad qualification thresholds are rejected, never judged against", () => {
  const short = [row(0, "shift-start"), row(5, "quality-gate", { status: "OK" }), row(6, "shift-end")];
  // Negative/Infinity bars would have qualified this 6-minute run.
  assert.throws(() => verifyEvidence(short, { minHours: -1 }), /minHours/);
  assert.throws(() => verifyEvidence(short, { minHours: 0 }), /minHours/);
  assert.throws(() => verifyEvidence(short, { maxGapMinutes: Infinity }), /maxGapMinutes/);
  assert.throws(() => verifyEvidence(fullRun(), { minHours: NaN }), /minHours/);
  assert.throws(() => verifyEvidence(fullRun(), { maxGapMinutes: "30" }), /maxGapMinutes/);
  // Sane custom bars still work.
  assert.equal(verifyEvidence(fullRun(), { minHours: 5, maxGapMinutes: 20 }).ok, true);
});

test("non-object rows fail evidence checks instead of crashing the verifier", () => {
  const v = verifyEvidence([null, 42, ...fullRun()]);
  assert.equal(v.checks.chainIntact, false);
  assert.equal(v.ok, false);
  assert.match(evidenceReport(v), /BROKEN/);
});
