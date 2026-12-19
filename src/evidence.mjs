// Evidence verifier for the >=6h unattended-run requirement: judges a shift
// log the way a reviewer would. Span alone is not enough — heartbeats must
// cover the window without a long silent gap, the shift must have ended,
// and no item may be left started-but-unsettled. A recovery (second
// shift-start) is reported as pull-the-plug proof, not a failure.
import { replay, verifyChain } from "./shiftlog.mjs";

export function verifyEvidence(rows, { minHours = 6, maxGapMinutes = 30 } = {}) {
  // Thresholds are the qualification bar itself: a negative minHours or an
  // infinite maxGapMinutes would let a short/silent run report QUALIFIES,
  // and NaN would fail every check with no hint why. Reject bad bars loudly
  // instead of judging evidence against them.
  for (const [name, v] of [["minHours", minHours], ["maxGapMinutes", maxGapMinutes]]) {
    if (!Number.isFinite(v) || v <= 0) {
      throw new TypeError(`verifyEvidence: ${name} must be a finite positive number, got ${v}`);
    }
  }
  const state = replay(rows);
  const stamps = rows.map(r => Date.parse(r?.ts)).filter(Number.isFinite).sort((a, b) => a - b);
  let maxGapMinutesSeen = 0;
  for (let i = 1; i < stamps.length; i++) {
    maxGapMinutesSeen = Math.max(maxGapMinutesSeen, (stamps[i] - stamps[i - 1]) / 60000);
  }
  const chain = verifyChain(rows);
  const checks = {
    chainIntact: chain.ok,
    span: state.spanHours >= minHours,
    coverage: stamps.length > 1 && maxGapMinutesSeen <= maxGapMinutes,
    ended: state.ended,
    settled: state.pending.length === 0,
    gateRecorded: state.gate !== "UNKNOWN",
  };
  return {
    ok: Object.values(checks).every(Boolean),
    checks,
    spanHours: state.spanHours,
    maxGapMinutes: Math.round(maxGapMinutesSeen * 100) / 100,
    starts: state.starts,
    recovered: state.starts > 1,
    done: state.done.length, human: state.human.length, pending: state.pending,
    gate: state.gate,
    chain,
  };
}

export function evidenceReport(v) {
  const mark = b => (b ? "PASS" : "FAIL");
  return [
    `# Unattended-run evidence`,
    `- Span: ${v.spanHours}h [${mark(v.checks.span)}]`,
    `- Heartbeat coverage: max gap ${v.maxGapMinutes}min [${mark(v.checks.coverage)}]`,
    `- Shift ended cleanly: [${mark(v.checks.ended)}]`,
    `- All started items settled: [${mark(v.checks.settled)}]${v.pending.length ? ` pending=${v.pending.join(",")}` : ""}`,
    `- Quality gate recorded: ${v.gate} [${mark(v.checks.gateRecorded)}]`,
    `- Log hash chain: ${v.chain.legacy ? "legacy unhashed log" : v.chain.ok ? `intact (${v.chain.hashed} rows, tip ${v.chain.tip.slice(0, 12)}…)` : `BROKEN at seq ${v.chain.brokenAt}: ${v.chain.reason}`} [${mark(v.checks.chainIntact)}]`,
    `- Pull-the-plug recovery shown: ${v.recovered ? `yes (${v.starts} starts)` : "no"}`,
    `- Items done: ${v.done}; waiting for human: ${v.human}`,
    `- Verdict: ${v.ok ? "QUALIFIES" : "DOES NOT QUALIFY YET"}`,
  ].join("\n") + "\n";
}
