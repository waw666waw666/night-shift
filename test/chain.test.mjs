import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openShiftLog, readShiftLog, verifyChain } from "../src/shiftlog.mjs";
import { verifyEvidence } from "../src/evidence.mjs";

const tmp = () => join(mkdtempSync(join(tmpdir(), "ns-chain-")), "shift.jsonl");
const clock = (times) => { let i = 0; return () => new Date(times[Math.min(i++, times.length - 1)]); };

function makeLog() {
  const p = tmp();
  const log = openShiftLog(p, clock([
    "2026-12-20T00:00:00Z", "2026-12-20T00:01:00Z",
    "2026-12-20T00:02:00Z", "2026-12-20T06:30:00Z"]));
  log.start(); log.itemStart("A"); log.itemDone("A", "fixed"); log.end("done");
  return p;
}

test("fresh log is hash-chained and verifies", () => {
  const rows = readShiftLog(makeLog());
  assert.equal(rows.length, 4);
  assert.deepEqual(rows.map(r => r.seq), [0, 1, 2, 3]);
  const v = verifyChain(rows);
  assert.equal(v.ok, true);
  assert.equal(v.hashed, 4);
  assert.equal(v.tip, rows[3].hash);
});

test("editing a row breaks the chain at that seq", () => {
  const rows = readShiftLog(makeLog());
  rows[2] = { ...rows[2], detail: "forged" };
  const v = verifyChain(rows);
  assert.equal(v.ok, false);
  assert.equal(v.brokenAt, 2);
  assert.match(v.reason, /edited/);
});

test("deleting or reordering rows breaks the chain", () => {
  const rows = readShiftLog(makeLog());
  assert.equal(verifyChain([rows[0], rows[2], rows[3]]).ok, false);
  assert.equal(verifyChain([rows[0], rows[2], rows[1], rows[3]]).ok, false);
});

test("restart resumes the chain instead of restarting seq", () => {
  const p = makeLog();
  const log2 = openShiftLog(p, clock(["2026-12-20T07:00:00Z"]));
  const row = log2.heartbeat("after restart");
  assert.equal(row.seq, 4);
  assert.equal(verifyChain(readShiftLog(p)).ok, true);
});

test("legacy unhashed rows pass as legacy; evidence flags tampering", () => {
  assert.deepEqual(verifyChain([{ ts: "2026-12-20T00:00:00Z", kind: "shift-start" }]).legacy, true);
  const rows = readShiftLog(makeLog());
  rows[1] = { ...rows[1], key: "B" };
  const v = verifyEvidence(rows);
  assert.equal(v.checks.chainIntact, false);
  assert.equal(v.ok, false);
});
