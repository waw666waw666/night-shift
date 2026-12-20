import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openShiftLog, readShiftLog, replay, verifyChain } from "../src/shiftlog.mjs";

function tmpLog() { return join(mkdtempSync(join(tmpdir(), "ns-")), "run.jsonl"); }
function clock(times) { let i = 0; return () => new Date(times[Math.min(i++, times.length - 1)]); }

test("pull-the-plug: started-but-unfinished returns to pending, done never redone", () => {
  const p = tmpLog();
  const log = openShiftLog(p, clock(["2026-12-20T00:00:00Z", "2026-12-20T00:01:00Z",
    "2026-12-20T00:02:00Z", "2026-12-20T00:03:00Z", "2026-12-20T00:04:00Z"]));
  log.start(); log.itemStart("A"); log.itemDone("A"); log.itemStart("B"); log.itemStart("C");
  appendFileSync(p, '{"ts":"2026-12-20T00:05:00Z","kind":"item-d'); // torn line from hard kill
  const s = replay(readShiftLog(p));
  assert.deepEqual(s.done, ["A"]);
  assert.deepEqual(s.pending.sort(), ["B", "C"]);
  assert.equal(s.recovered, true);
});

test("six-hour span is measured from first to last event", () => {
  const p = tmpLog();
  const log = openShiftLog(p, clock(["2026-12-20T00:00:00Z", "2026-12-20T06:30:00Z"]));
  log.start(); log.end("done");
  const s = replay(readShiftLog(p));
  assert.equal(s.spanHours, 6.5);
  assert.equal(s.meetsSixHours, true);
  assert.equal(s.ended, true);
});

test("short run does not meet six hours; missing log replays empty", () => {
  const p = tmpLog();
  const log = openShiftLog(p, clock(["2026-12-20T00:00:00Z", "2026-12-20T01:00:00Z"]));
  log.start(); log.heartbeat();
  assert.equal(replay(readShiftLog(p)).meetsSixHours, false);
  assert.deepEqual(replay(readShiftLog(p + ".nope")).pending, []);
});

test("non-object JSON lines never crash replay, chain verify, or resume", () => {
  const p = tmpLog();
  const log = openShiftLog(p, clock(["2026-12-20T00:00:00Z", "2026-12-20T00:01:00Z"]));
  log.start(); log.itemStart("A");
  appendFileSync(p, "null\n42\n\"stray\"\n[1,2]\n");
  const rows = readShiftLog(p);
  assert.equal(rows.length, 2);
  assert.deepEqual(replay(rows).pending, ["A"]);
  assert.equal(verifyChain(rows).ok, true);
  // Direct callers handing verifyChain/replay a bad row get a verdict, not a crash.
  assert.equal(verifyChain([null]).ok, false);
  assert.match(verifyChain([null]).reason, /non-object/);
  assert.deepEqual(replay([null, 42]).pending, []);
  // Resume after the stray lines still extends the same chain.
  const log2 = openShiftLog(p, clock(["2026-12-20T00:02:00Z"]));
  log2.itemDone("A");
  assert.equal(verifyChain(readShiftLog(p)).ok, true);
  assert.deepEqual(replay(readShiftLog(p)).done, ["A"]);
});

test("a new shift-start resets ended and gate from the previous shift", () => {
  const rows = [
    { ts: "2026-12-20T00:00:00Z", kind: "shift-start" },
    { ts: "2026-12-20T00:01:00Z", kind: "item-done", key: "A" },
    { ts: "2026-12-20T00:02:00Z", kind: "quality-gate", status: "OK" },
    { ts: "2026-12-20T00:03:00Z", kind: "shift-end" },
    { ts: "2026-12-21T00:00:00Z", kind: "shift-start" },
  ];
  const running = replay(rows);
  assert.equal(running.ended, false);
  assert.equal(running.gate, "UNKNOWN");
  const endedNoGate = replay([...rows,
    { ts: "2026-12-21T01:00:00Z", kind: "shift-end" }]);
  assert.equal(endedNoGate.ended, true);
  assert.equal(endedNoGate.gate, "UNKNOWN"); // not inherited OK
});

test("last settlement wins: done-then-human and human-then-done", () => {
  const base = [{ ts: "2026-12-20T00:00:00Z", kind: "shift-start" },
    { ts: "2026-12-20T00:01:00Z", kind: "item-start", key: "A" }];
  const rolledBack = replay([...base,
    { ts: "2026-12-20T00:02:00Z", kind: "item-done", key: "A" },
    { ts: "2026-12-20T00:03:00Z", kind: "item-human", key: "A" }]);
  assert.deepEqual(rolledBack.done, []);
  assert.deepEqual(rolledBack.human, ["A"]);
  assert.deepEqual(rolledBack.pending, []);
  const retried = replay([...base,
    { ts: "2026-12-20T00:02:00Z", kind: "item-human", key: "A" },
    { ts: "2026-12-20T00:03:00Z", kind: "item-done", key: "A" }]);
  assert.deepEqual(retried.done, ["A"]);
  assert.deepEqual(retried.human, []);
});

test("restarting a settled item reopens it as pending", () => {
  const base = [{ ts: "2026-12-20T00:00:00Z", kind: "shift-start" },
    { ts: "2026-12-20T00:01:00Z", kind: "item-start", key: "A" },
    { ts: "2026-12-20T00:02:00Z", kind: "item-start", key: "B" }];
  const rework = replay([...base,
    { ts: "2026-12-20T00:03:00Z", kind: "item-done", key: "A" },
    { ts: "2026-12-20T00:04:00Z", kind: "item-human", key: "B" },
    { ts: "2026-12-20T00:05:00Z", kind: "item-start", key: "A" },
    { ts: "2026-12-20T00:06:00Z", kind: "item-start", key: "B" }]);
  assert.deepEqual(rework.done, []);
  assert.deepEqual(rework.human, []);
  assert.deepEqual(rework.pending.sort(), ["A", "B"]);
  assert.equal(rework.recovered, true);
  // Settling again after the restart closes it normally.
  const resettled = replay([...base,
    { ts: "2026-12-20T00:03:00Z", kind: "item-done", key: "A" },
    { ts: "2026-12-20T00:04:00Z", kind: "item-start", key: "A" },
    { ts: "2026-12-20T00:05:00Z", kind: "item-done", key: "A" }]);
  assert.deepEqual(resettled.done, ["A"]);
  assert.deepEqual(resettled.pending, ["B"]);
});

test("span uses earliest/latest valid stamps, not first/last rows", () => {
  // Clock stepped backwards before shift-end, plus one unparseable ts:
  // first-to-last row math would give a negative/NaN span and fail a run
  // whose heartbeat coverage is fine.
  const s = replay([
    { ts: "2026-12-20T00:00:00Z", kind: "shift-start" },
    { ts: "not-a-time", kind: "heartbeat" },
    { ts: "2026-12-20T06:30:00Z", kind: "heartbeat" },
    { ts: "2026-12-20T05:00:00Z", kind: "shift-end" }]);
  assert.equal(s.spanHours, 6.5);
  assert.equal(s.meetsSixHours, true);
  assert.equal(s.firstTs, "2026-12-20T00:00:00Z");
  assert.equal(s.lastTs, "2026-12-20T06:30:00Z");
  const noStamps = replay([{ ts: "junk", kind: "shift-start" }]);
  assert.equal(noStamps.spanHours, 0);
  assert.equal(noStamps.firstTs, null);
});

test("keyless item rows settle nothing and park no undefined pending", () => {
  const s = replay([
    { ts: "2026-12-20T00:00:00Z", kind: "shift-start" },
    { ts: "2026-12-20T00:01:00Z", kind: "item-start" },
    { ts: "2026-12-20T00:02:00Z", kind: "item-done", key: "  " },
    { ts: "2026-12-20T00:03:00Z", kind: "item-human", key: 42 },
    { ts: "2026-12-20T00:04:00Z", kind: "item-done", key: "A" },
    { ts: "2026-12-20T00:05:00Z", kind: "shift-end" }]);
  assert.deepEqual(s.done, ["A"]); // only the identifiable fix counts
  assert.deepEqual(s.human, []);
  assert.deepEqual(s.pending, []);
});

test("gate row without a usable status records no verdict", () => {
  const base = [{ ts: "2026-12-20T00:00:00Z", kind: "shift-start" }];
  for (const bad of [undefined, "  ", 42, null]) {
    const s = replay([...base,
      { ts: "2026-12-20T00:01:00Z", kind: "quality-gate", status: bad },
      { ts: "2026-12-20T00:02:00Z", kind: "shift-end" }]);
    assert.equal(s.gate, "UNKNOWN");
  }
  // A real verdict still lands, trimmed; a later bad row clears it rather
  // than leaving a stale OK standing.
  const ok = replay([...base,
    { ts: "2026-12-20T00:01:00Z", kind: "quality-gate", status: " OK " }]);
  assert.equal(ok.gate, "OK");
  const cleared = replay([...base,
    { ts: "2026-12-20T00:01:00Z", kind: "quality-gate", status: "OK" },
    { ts: "2026-12-20T00:02:00Z", kind: "quality-gate" }]);
  assert.equal(cleared.gate, "UNKNOWN");
});

test("padded log keys trim to one identity in replay", () => {
  const s = replay([
    { ts: "2026-12-20T00:00:00Z", kind: "shift-start" },
    { ts: "2026-12-20T00:01:00Z", kind: "item-start", key: " A " },
    { ts: "2026-12-20T00:02:00Z", kind: "item-done", key: "A" },
    { ts: "2026-12-20T00:03:00Z", kind: "item-start", key: "B" },
    { ts: "2026-12-20T00:04:00Z", kind: "item-human", key: " B " },
    { ts: "2026-12-20T00:05:00Z", kind: "shift-end" }]);
  assert.deepEqual(s.done, ["A"]);
  assert.deepEqual(s.human, ["B"]);
  assert.deepEqual(s.pending, []); // no padded ghost left pending
});

test("append redacts secrets before writing, chain stays intact", () => {
  const p = tmpLog();
  const log = openShiftLog(p, clock(["2026-12-20T00:00:00Z", "2026-12-20T00:01:00Z"]));
  log.start();
  const row = log.itemDone("A", "api failed token=supersecretvalue123 retry ok");
  assert.ok(!row.detail.includes("supersecretvalue123"));
  const rows = readShiftLog(p);
  assert.ok(!JSON.stringify(rows).includes("supersecretvalue123"));
  assert.equal(verifyChain(rows).ok, true);
});
