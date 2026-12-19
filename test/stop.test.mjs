import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { superviseShift } from "../src/supervisor.mjs";
import { readShiftLog, replay } from "../src/shiftlog.mjs";

const safe = key => ({ key, type: "CODE_SMELL", severity: "MINOR", effort: "10min", status: "OPEN" });
const tmpLog = () => join(mkdtempSync(join(tmpdir(), "ns-stop-")), "shift.jsonl");

test("abort during poll sleep stops promptly and still ends the log", async () => {
  const controller = new AbortController();
  let t = Date.parse("2026-12-20T22:00:00.000Z");
  const logPath = tmpLog();
  const started = Date.now();
  setTimeout(() => controller.abort(), 50);
  const r = await superviseShift({
    logPath,
    fetchIssues: async () => [safe("A")],
    fetchGate: async () => "OK",
    fixer: async () => "patched",
    durationMs: 6 * 3600000,
    pollMs: 15 * 60000,
    now: () => new Date(t),
    // Real-ish sleep that would block 10s; abort must cut it short.
    sleep: ms => new Promise(res => { t += ms; setTimeout(res, 10000); }),
    signal: controller.signal,
    maxPolls: 99,
  });
  assert.equal(r.stopped, true);
  assert.equal(r.polls, 1);
  assert.equal(r.fixed, 1);
  assert.ok(Date.now() - started < 5000, "stop must not wait out the poll interval");
  const rows = readShiftLog(logPath);
  assert.equal(rows.at(-1).kind, "shift-end");
  assert.match(rows.at(-1).summary, /stopped=signal/);
  assert.equal(replay(rows).ended, true);
});

test("already-aborted signal runs zero polls but logs start and end", async () => {
  const controller = new AbortController();
  controller.abort();
  const logPath = tmpLog();
  const r = await superviseShift({
    logPath,
    fetchIssues: async () => { throw new Error("must not poll"); },
    durationMs: 6 * 3600000,
    pollMs: 15 * 60000,
    signal: controller.signal,
  });
  assert.equal(r.stopped, true);
  assert.equal(r.polls, 0);
  const kinds = readShiftLog(logPath).map(x => x.kind);
  assert.deepEqual(kinds, ["shift-start", "shift-end"]);
});

test("restart after graceful stop does not redo settled items", async () => {
  const logPath = tmpLog();
  let t = Date.parse("2026-12-20T22:00:00.000Z");
  const clock = { now: () => new Date(t), sleep: async ms => { t += ms; } };
  const controller = new AbortController();
  let fixes = 0;
  const first = superviseShift({
    logPath,
    fetchIssues: async () => [safe("A")],
    fetchGate: async () => "OK",
    fixer: async () => { fixes++; return "patched"; },
    durationMs: 6 * 3600000,
    pollMs: 15 * 60000,
    ...clock,
    sleep: async ms => { t += ms; controller.abort(); },
    signal: controller.signal,
  });
  const r1 = await first;
  assert.equal(r1.stopped, true);
  assert.equal(fixes, 1);
  const r2 = await superviseShift({
    logPath,
    fetchIssues: async () => [safe("A"), safe("B")],
    fetchGate: async () => "OK",
    fixer: async () => { fixes++; return "patched"; },
    durationMs: 15 * 60000,
    pollMs: 15 * 60000,
    ...clock,
  });
  assert.equal(r2.fixed, 1, "only the new item B is fixed on restart");
  assert.equal(fixes, 2);
});
