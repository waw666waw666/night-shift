import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { superviseShift } from "../src/supervisor.mjs";
import { verifyEvidence } from "../src/evidence.mjs";
import { handoverReport } from "../src/handover.mjs";

const safe = key => ({ key, type: "CODE_SMELL", severity: "MINOR", effort: "10min", status: "OPEN" });
const vuln = key => ({ key, type: "VULNERABILITY", severity: "MAJOR", effort: "10min", status: "OPEN" });

// Fake clock: sleep() advances time instantly, so 6h runs in milliseconds.
function fakeClock(startIso = "2026-12-20T22:00:00.000Z") {
  let t = Date.parse(startIso);
  return {
    now: () => new Date(t),
    sleep: async ms => { t += ms; },
  };
}
const tmpLog = () => join(mkdtempSync(join(tmpdir(), "ns-")), "shift.jsonl");

test("full 6h shift qualifies as unattended evidence", async () => {
  const clock = fakeClock();
  const r = await superviseShift({
    logPath: tmpLog(),
    fetchIssues: async () => [safe("A"), vuln("B")],
    fetchGate: async () => "OK",
    fixer: async () => "patched",
    durationMs: 6 * 3600000,
    pollMs: 30 * 60000,
    ...clock,
  });
  assert.equal(r.fixed, 1);
  assert.equal(r.routed, 1);
  assert.equal(r.pollFailures, 0);
  const ev = verifyEvidence(r.rows);
  assert.equal(ev.ok, true, JSON.stringify(ev));
  assert.ok(ev.spanHours >= 6);
  assert.ok(ev.maxGapMinutes <= 30);
  assert.match(handoverReport(r.rows), /QUALIFIES/);
  assert.match(handoverReport(r.rows), /SAFE TO MERGE/);
});

test("settled items never redone; new mid-shift issue picked up", async () => {
  const clock = fakeClock();
  let poll = 0;
  const fixedKeys = [];
  const r = await superviseShift({
    logPath: tmpLog(),
    fetchIssues: async () => (++poll < 3 ? [safe("A")] : [safe("A"), safe("C")]),
    fetchGate: async () => "OK",
    fixer: async item => { fixedKeys.push(item.key); return "ok"; },
    durationMs: 2 * 3600000,
    pollMs: 30 * 60000,
    ...clock,
  });
  assert.deepEqual(fixedKeys, ["A", "C"]);
  assert.equal(r.fixed, 2);
});

test("poll failure heartbeats and retries, shift survives", async () => {
  const clock = fakeClock();
  let poll = 0;
  const r = await superviseShift({
    logPath: tmpLog(),
    fetchIssues: async () => {
      if (++poll === 2) throw new Error("sonar unreachable");
      return [safe("A")];
    },
    fetchGate: async () => "ERROR",
    fixer: async () => "ok",
    durationMs: 90 * 60000,
    pollMs: 30 * 60000,
    ...clock,
  });
  assert.equal(r.pollFailures, 1);
  assert.equal(r.fixed, 1);
  assert.equal(r.gate, "ERROR");
  assert.ok(r.rows.some(row => row.kind === "heartbeat" && /FAILED/.test(row.note)));
  assert.match(handoverReport(r.rows), /DO NOT MERGE/);
});

test("restart after pull-the-plug does not redo settled work", async () => {
  const logPath = tmpLog();
  const clock1 = fakeClock();
  await superviseShift({
    logPath,
    fetchIssues: async () => [safe("A"), vuln("B")],
    fetchGate: async () => "OK",
    fixer: async () => "ok",
    durationMs: 30 * 60000,
    pollMs: 30 * 60000,
    ...clock1,
  });
  const clock2 = fakeClock("2026-12-21T00:00:00.000Z");
  let fixerCalls = 0;
  const r = await superviseShift({
    logPath,
    fetchIssues: async () => [safe("A"), vuln("B")],
    fetchGate: async () => "OK",
    fixer: async () => { fixerCalls++; return "ok"; },
    durationMs: 30 * 60000,
    pollMs: 30 * 60000,
    ...clock2,
  });
  assert.equal(fixerCalls, 0);
  assert.equal(r.fixed, 0);
  assert.equal(r.state.starts, 2);
});

test("hung fixer times out to human list; shift continues to next item", async () => {
  const clock = fakeClock();
  const r = await superviseShift({
    logPath: tmpLog(),
    fetchIssues: async () => [safe("HANG"), safe("OK1")],
    fetchGate: async () => "OK",
    fixer: item => (item.key === "HANG" ? new Promise(() => {}) : Promise.resolve("patched")),
    fixerTimeoutMs: 30,
    durationMs: 1000,
    pollMs: 60000,
    ...clock,
  });
  assert.equal(r.fixed, 1);
  assert.equal(r.routed, 1);
  assert.match(JSON.stringify(r.rows), /fixer timed out after 30ms/);
});

test("non-positive fixerTimeoutMs is rejected up front", async () => {
  await assert.rejects(
    superviseShift({ logPath: tmpLog(), fetchIssues: async () => [], fixerTimeoutMs: 0 }),
    /fixerTimeoutMs must be a positive number/,
  );
});

test("hung fetchIssues times out as poll failure; shift retries and recovers", async () => {
  const clock = fakeClock();
  let calls = 0;
  const r = await superviseShift({
    logPath: tmpLog(),
    fetchIssues: () => (++calls === 1 ? new Promise(() => {}) : Promise.resolve([safe("A")])),
    fetchGate: async () => "OK",
    fixer: async () => "patched",
    pollTimeoutMs: 30,
    durationMs: 2 * 3600000,
    pollMs: 30 * 60000,
    ...clock,
  });
  assert.equal(r.pollFailures, 1);
  assert.equal(r.fixed, 1);
  assert.match(JSON.stringify(r.rows), /fetchIssues timed out after 30ms/);
});

test("hung fetchGate degrades to UNKNOWN without failing the poll", async () => {
  const clock = fakeClock();
  const r = await superviseShift({
    logPath: tmpLog(),
    fetchIssues: async () => [safe("A")],
    fetchGate: () => new Promise(() => {}),
    fixer: async () => "patched",
    pollTimeoutMs: 30,
    durationMs: 1000,
    pollMs: 60000,
    ...clock,
  });
  assert.equal(r.pollFailures, 0);
  assert.equal(r.fixed, 1);
  assert.equal(r.gate, "UNKNOWN");
});

test("non-positive pollTimeoutMs is rejected up front", async () => {
  await assert.rejects(
    superviseShift({ logPath: tmpLog(), fetchIssues: async () => [], pollTimeoutMs: 0 }),
    /pollTimeoutMs must be a positive number/,
  );
});

test("NaN durationMs is rejected up front instead of busy-polling forever", async () => {
  await assert.rejects(
    superviseShift({ logPath: tmpLog(), fetchIssues: async () => [], durationMs: NaN }),
    /durationMs must be a positive number/,
  );
  await assert.rejects(
    superviseShift({ logPath: tmpLog(), fetchIssues: async () => [], durationMs: 0 }),
    /durationMs must be a positive number/,
  );
});

test("non-finite pollMs is rejected up front", async () => {
  await assert.rejects(
    superviseShift({ logPath: tmpLog(), fetchIssues: async () => [], pollMs: Infinity }),
    /pollMs must be a positive number/,
  );
  await assert.rejects(
    superviseShift({ logPath: tmpLog(), fetchIssues: async () => [], pollMs: NaN }),
    /pollMs must be a positive number/,
  );
});

test("null fetchIssues result is a poll failure, not a silent empty night", async () => {
  const clock = fakeClock();
  let call = 0;
  const r = await superviseShift({
    logPath: tmpLog(),
    fetchIssues: async () => (++call === 1 ? null : [safe("A")]),
    fetchGate: async () => "OK",
    fixer: async () => "patched",
    durationMs: 31 * 60000,
    pollMs: 30 * 60000,
    ...clock,
  });
  assert.equal(r.pollFailures, 1);
  assert.equal(r.fixed, 1);
  assert.ok(r.rows.some(row => row.kind === "heartbeat" && /FAILED: planNight needs an array/.test(row.note ?? "")));
});

test("undefined fetchIssues result is a poll failure too", async () => {
  const clock = fakeClock();
  const r = await superviseShift({
    logPath: tmpLog(),
    fetchIssues: async () => undefined,
    durationMs: 1000,
    pollMs: 60000,
    ...clock,
  });
  assert.equal(r.pollFailures, 1);
  assert.equal(r.fixed, 0);
  assert.equal(r.routed, 0);
});

test("invalid clock is rejected before the evidence log opens", async () => {
  await assert.rejects(
    superviseShift({ logPath: tmpLog(), fetchIssues: async () => [], now: () => new Date(NaN) }),
    /now\(\) must return a valid Date/,
  );
});

test("maxPolls must be Infinity or a positive integer", async () => {
  for (const bad of [NaN, 0, -1, 1.5]) {
    await assert.rejects(
      superviseShift({ logPath: tmpLog(), fetchIssues: async () => [], maxPolls: bad }),
      /maxPolls must be Infinity or a positive integer/,
    );
  }
});

test("clock going invalid mid-shift ends the shift instead of busy-polling", async () => {
  let calls = 0;
  const r = await superviseShift({
    logPath: tmpLog(),
    fetchIssues: async () => [safe("A")],
    fixer: async () => "patched",
    durationMs: 3600000,
    pollMs: 60000,
    now: () => (++calls <= 8 ? new Date("2026-12-20T22:00:00.000Z") : new Date(NaN)),
    sleep: async () => {},
  });
  assert.equal(r.polls, 1);
  assert.equal(r.fixed, 1);
  assert.ok(r.rows.some(row => row.kind === "heartbeat" && /clock invalid/.test(row.note ?? "")));
  assert.ok(r.rows.some(row => row.kind === "shift-end"));
});

test("sleep failure ends the shift truthfully instead of crashing", async () => {
  const r = await superviseShift({
    logPath: tmpLog(),
    fetchIssues: async () => [safe("A")],
    fetchGate: async () => "OK",
    fixer: async () => "patched",
    durationMs: 3600000,
    pollMs: 60000,
    now: () => new Date("2026-12-20T22:00:00.000Z"),
    sleep: async () => { throw new Error("timer subsystem down"); },
  });
  assert.equal(r.polls, 1);
  assert.equal(r.fixed, 1);
  assert.ok(r.rows.some(row => row.kind === "heartbeat" && /sleep failed: timer subsystem down/.test(row.note ?? "")));
  assert.ok(r.rows.some(row => row.kind === "shift-end"));
});

test("malformed signal is rejected before the evidence log opens", async () => {
  for (const bad of [{}, "stop", { aborted: false }]) {
    await assert.rejects(
      superviseShift({ logPath: tmpLog(), fetchIssues: async () => [], signal: bad }),
      /signal must be an AbortSignal/,
    );
  }
});

test("non-string gate degrades to UNKNOWN instead of corrupting evidence", async () => {
  for (const bad of [{ status: "OK" }, null, 42, "  "]) {
    const clock = fakeClock();
    const r = await superviseShift({
      logPath: tmpLog(),
      fetchIssues: async () => [safe("A")],
      fetchGate: async () => bad,
      fixer: async () => "patched",
      durationMs: 1000,
      pollMs: 60000,
      ...clock,
    });
    assert.equal(r.gate, "UNKNOWN");
    assert.equal(r.fixed, 1);
    assert.ok(r.rows.every(row => row.kind !== "quality-gate" || row.status === "UNKNOWN"));
  }
});

test("padded gate status is trimmed before it is recorded", async () => {
  const clock = fakeClock();
  const r = await superviseShift({
    logPath: tmpLog(),
    fetchIssues: async () => [safe("A")],
    fetchGate: async () => " OK ",
    fixer: async () => "patched",
    durationMs: 1000,
    pollMs: 60000,
    ...clock,
  });
  assert.equal(r.gate, "OK");
  assert.equal(r.state.gate, "OK");
  assert.ok(r.rows.every(row => row.kind !== "quality-gate" || row.status === "OK"));
});

test("non-function collaborators are rejected before the evidence log opens", async () => {
  const { existsSync } = await import("node:fs");
  const cases = [
    [{ fetchIssues: "sonar" }, /fetchIssues must be a function/],
    [{ fetchIssues: async () => [], fetchGate: "OK" }, /fetchGate must be a function/],
    [{ fetchIssues: async () => [], fixer: {} }, /fixer must be a function/],
    [{ fetchIssues: async () => [], now: 42 }, /now must be a function/],
    [{ fetchIssues: async () => [], sleep: null }, /sleep must be a function/],
    [{ fetchIssues: async () => [], logPath: "" }, /logPath must be a non-empty string/],
  ];
  for (const [opts, pattern] of cases) {
    const logPath = opts.logPath ?? tmpLog();
    await assert.rejects(superviseShift({ logPath, ...opts }), pattern);
    if (logPath) assert.equal(existsSync(logPath), false, "no evidence log opened");
  }
});

test("throwing clock is treated like an invalid clock, not a crash", async () => {
  const { existsSync } = await import("node:fs");
  const badPath = tmpLog();
  await assert.rejects(
    superviseShift({ logPath: badPath, fetchIssues: async () => [], now: () => { throw new Error("clock exploded"); } }),
    /now\(\) must return a valid Date/,
  );
  assert.equal(existsSync(badPath), false, "no evidence log opened");
  let broken = false;
  const r = await superviseShift({
    logPath: tmpLog(),
    fetchIssues: async () => [safe("A")],
    fixer: async () => { broken = true; return "patched"; },
    durationMs: 3600000,
    pollMs: 60000,
    now: () => { if (broken) throw new Error("clock exploded"); return new Date("2026-12-20T22:00:00.000Z"); },
    sleep: async () => {},
  });
  assert.equal(r.polls, 1);
  assert.equal(r.fixed, 1);
  assert.ok(r.rows.some(row => row.kind === "heartbeat" && /clock invalid/.test(row.note ?? "")));
  assert.ok(r.rows.some(row => row.kind === "shift-end"));
});
