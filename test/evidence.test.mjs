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
  assert.equal(v.checks.gatePassing, false);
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

test("log with no shift-start never qualifies, however long it spans", () => {
  const rows = [];
  for (let m = 0; m <= 360; m += 15) rows.push(row(m, "heartbeat"));
  rows.push(row(361, "quality-gate", { status: "OK" }), row(362, "shift-end"));
  const v = verifyEvidence(rows);
  assert.equal(v.starts, 0);
  assert.equal(v.checks.started, false);
  assert.equal(v.ok, false);
  assert.match(evidenceReport(v), /Shift started: 0 starts \[FAIL\]/);
});

test("pre-shift heartbeats and a previous ended shift do not pad the window", () => {
  const late = [];
  for (let m = 0; m <= 360; m += 15) late.push(row(m, "heartbeat"));
  late.push(row(359, "shift-start"), row(361, "quality-gate", { status: "OK" }), row(362, "shift-end"));
  const v1 = verifyEvidence(late);
  assert.equal(v1.checks.span, false);
  assert.equal(v1.ok, false);
  // Two back-to-back 3h shifts are not one 6h unattended run.
  const two = [];
  for (const base of [0, 200]) {
    two.push(row(base, "shift-start"));
    for (let m = base + 15; m <= base + 180; m += 15) two.push(row(m, "heartbeat"));
    two.push(row(base + 181, "quality-gate", { status: "OK" }), row(base + 182, "shift-end"));
  }
  const v2 = verifyEvidence(two);
  assert.equal(v2.checks.span, false);
  assert.equal(v2.ok, false);
});

test("post-end heartbeats and a second shift-end do not extend the window", () => {
  const rows = [row(0, "shift-start")];
  for (let m = 15; m <= 60; m += 15) rows.push(row(m, "heartbeat"));
  rows.push(row(61, "quality-gate", { status: "OK" }), row(62, "shift-end"));
  for (let m = 75; m <= 390; m += 15) rows.push(row(m, "heartbeat"));
  rows.push(row(392, "shift-end"));
  const v = verifyEvidence(rows);
  assert.equal(v.spanHours, 1.03);
  assert.equal(v.checks.span, false);
  assert.equal(v.ok, false);
});

test("gate and settlement appended after shift-end do not qualify the shift", () => {
  const rows = [row(0, "shift-start"), row(1, "item-start", { key: "A" })];
  for (let m = 15; m <= 360; m += 15) rows.push(row(m, "heartbeat"));
  rows.push(row(362, "shift-end"), row(363, "item-done", { key: "A" }),
    row(364, "quality-gate", { status: "OK" }));
  const v = verifyEvidence(rows);
  assert.equal(v.checks.span, true);
  assert.equal(v.checks.coverage, true);
  assert.equal(v.checks.settled, false);
  assert.deepEqual(v.pending, ["A"]);
  assert.equal(v.checks.gatePassing, false);
  assert.equal(v.ok, false);
});

test("backdated heartbeats appended after shift-end do not fill a silent gap", () => {
  const rows = [row(0, "shift-start"), row(1, "item-start", { key: "A" }), row(2, "item-done", { key: "A" })];
  for (let m = 15; m <= 360; m += 15) if (m < 60 || m > 180) rows.push(row(m, "heartbeat"));
  rows.push(row(361, "quality-gate", { status: "OK" }), row(362, "shift-end"));
  for (let m = 60; m <= 180; m += 15) rows.push(row(m, "heartbeat"));
  const v = verifyEvidence(rows);
  assert.equal(v.checks.span, true);
  assert.equal(v.checks.coverage, false);
  assert.equal(v.ok, false);
});

test("backdated heartbeats inside the segment do not fill a silent gap", () => {
  const rows = [row(0, "shift-start"), row(1, "item-start", { key: "A" }), row(2, "item-done", { key: "A" })];
  for (let m = 15; m <= 360; m += 15) if (m < 60 || m > 180) rows.push(row(m, "heartbeat"));
  // Backfill appended before shift-end, timestamps hours behind the rows
  // above them: sorting stamps used to let this fill the 60-180 gap.
  for (let m = 60; m <= 180; m += 15) rows.push(row(m, "heartbeat"));
  rows.push(row(361, "quality-gate", { status: "OK" }), row(362, "shift-end"));
  const v = verifyEvidence(rows);
  assert.equal(v.checks.span, true);
  assert.equal(v.checks.coverage, false);
  assert.equal(v.ok, false);
  // A small clock step backwards mid-shift still qualifies.
  const stepped = fullRun();
  stepped.splice(10, 0, row(118, "heartbeat"));
  assert.equal(verifyEvidence(stepped).ok, true);
});

test("a failing quality gate does not qualify, however clean the run", () => {
  const rows = fullRun().map(r => r.kind === "quality-gate" ? { ...r, status: "ERROR" } : r);
  const v = verifyEvidence(rows);
  assert.equal(v.gate, "ERROR");
  assert.equal(v.checks.gatePassing, false);
  assert.equal(v.ok, false);
  assert.match(evidenceReport(v), /Quality gate passing: ERROR \[FAIL\]/);
});

test("a run seconds short of 6h does not qualify on rounding", () => {
  // 359.7 minutes displays as 6.00h after rounding; the span check must
  // judge the raw duration, not the rounded display value.
  const rows = [row(0, "shift-start")];
  for (let m = 15; m <= 345; m += 15) rows.push(row(m, "heartbeat"));
  rows.push(row(359.7, "quality-gate", { status: "OK" }), row(359.7, "shift-end"));
  const v = verifyEvidence(rows);
  assert.equal(v.spanHours, 6);
  assert.equal(v.checks.span, false);
  assert.equal(v.ok, false);
  // Exactly six hours still qualifies.
  const exact = [row(0, "shift-start")];
  for (let m = 15; m <= 345; m += 15) exact.push(row(m, "heartbeat"));
  exact.push(row(360, "quality-gate", { status: "OK" }), row(360, "shift-end"));
  assert.equal(verifyEvidence(exact).ok, true);
});

test("a gate verdict from before the last fix does not qualify the final state", () => {
  const rows = [row(0, "shift-start"), row(10, "quality-gate", { status: "OK" })];
  for (let m = 20; m <= 350; m += 10) rows.push(row(m, "heartbeat"));
  rows.push(row(355, "item-start", { key: "A" }), row(358, "item-done", { key: "A" }),
    row(362, "shift-end"));
  const v = verifyEvidence(rows);
  assert.equal(v.gate, "OK");
  assert.equal(v.checks.gatePassing, false);
  assert.equal(v.ok, false);
  // Re-gating after the last item activity qualifies again.
  rows.splice(rows.length - 1, 0, row(360, "quality-gate", { status: "OK" }));
  assert.equal(verifyEvidence(rows).ok, true);
});

test("a backdated gate row appended after the last fix does not qualify", () => {
  const rows = [row(0, "shift-start")];
  for (let m = 15; m <= 345; m += 15) rows.push(row(m, "heartbeat"));
  rows.push(row(350, "item-start", { key: "A" }), row(355, "item-done", { key: "A" }));
  // Gate verdict timestamped hours before the fix, only its row position
  // is after it: row order alone used to count this as a fresh gate.
  rows.push(row(10, "quality-gate", { status: "OK" }), row(362, "shift-end"));
  const v = verifyEvidence(rows);
  assert.equal(v.gate, "OK");
  assert.equal(v.checks.gatePassing, false);
  assert.equal(v.ok, false);
  // A gate stamped at/after the last item activity qualifies again.
  rows.splice(rows.length - 1, 0, row(360, "quality-gate", { status: "OK" }));
  assert.equal(verifyEvidence(rows).ok, true);
});

test("a gate stamped outside the shift window does not qualify", () => {
  // Gate row before shift-end in the file, but stamped a week after the
  // shift ended: it never judged this shift, yet used to qualify it.
  const future = fullRun().map(r => r.kind === "quality-gate" ? row(10080, "quality-gate", { status: "OK" }) : r);
  const v1 = verifyEvidence(future);
  assert.equal(v1.gate, "OK");
  assert.equal(v1.checks.gatePassing, false);
  assert.equal(v1.ok, false);
  // Same for a gate stamped before the shift began on a no-item night.
  const past = [row(0, "shift-start")];
  for (let m = 15; m <= 360; m += 15) past.push(row(m, "heartbeat"));
  past.push(row(-10080, "quality-gate", { status: "OK" }), row(362, "shift-end"));
  const v2 = verifyEvidence(past);
  assert.equal(v2.checks.gatePassing, false);
  assert.equal(v2.ok, false);
  // A gate stamped exactly at shift-end still qualifies.
  const atEnd = fullRun().map(r => r.kind === "quality-gate" ? row(362, "quality-gate", { status: "OK" }) : r);
  assert.equal(verifyEvidence(atEnd).ok, true);
});

test("item activity stamped before shift-start does not qualify", () => {
  // Fix dated hours before the shift began, its row inside the segment:
  // this shift fixed nothing, yet used to report QUALIFIES.
  const rows = [row(0, "shift-start"), row(-300, "item-done", { key: "A" })];
  for (let m = 0; m <= 360; m += 15) rows.push(row(m, "heartbeat"));
  rows.push(row(361, "quality-gate", { status: "OK" }), row(362, "shift-end"));
  const v = verifyEvidence(rows);
  assert.equal(v.checks.gatePassing, false);
  assert.equal(v.ok, false);
});
