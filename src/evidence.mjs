// Evidence verifier for the >=6h unattended-run requirement: judges a shift
// log the way a reviewer would. Span alone is not enough — heartbeats must
// cover the window without a long silent gap, the shift must have ended,
// and no item may be left started-but-unsettled. A recovery (second
// shift-start) is reported as pull-the-plug proof, not a failure.
import { replay, verifyChain } from "./shiftlog.mjs";
import { redactSecrets } from "./redact.mjs";

export function verifyEvidence(rows, { minHours = 6, maxGapMinutes = 30 } = {}) {
  // Thresholds are the qualification bar itself: a negative minHours or an
  // infinite maxGapMinutes would let a short/silent run report QUALIFIES,
  // and Number.NaN would fail every check with no hint why. Reject bad bars loudly
  // instead of judging evidence against them.
  for (const [name, v] of [["minHours", minHours], ["maxGapMinutes", maxGapMinutes]]) {
    if (!Number.isFinite(v) || v <= 0) {
      throw new TypeError(`verifyEvidence: ${name} must be a finite positive number, got ${v}`);
    }
  }
  // Judge only the current shift's window: heartbeats logged before the
  // shift-start (or a previous, already-ended shift in the same file)
  // previously padded the span/coverage, so a shift that began minutes
  // before its end could qualify on 6h of pre-shift heartbeats. A
  // recovery start (no shift-end before it) keeps the original window;
  // a start after a shift-end begins a new window.
  let windowStartMs = null, windowEndMs = null, segmentClosed = false;
  let segmentStartIdx = -1, segmentEndIdx = -1;
  rows.forEach((r, i) => {
    if (!r || typeof r !== "object") return;
    const ms = Date.parse(r.ts);
    if (!Number.isFinite(ms)) return;
    if (r.kind === "shift-start") {
      if (windowStartMs === null || segmentClosed) {
        windowStartMs = ms; windowEndMs = null;
        segmentStartIdx = i; segmentEndIdx = -1;
      }
      segmentClosed = false;
    } else if (r.kind === "shift-end" && windowStartMs !== null && !segmentClosed) {
      // Only the first end closes the window: a stray second shift-end
      // (no new start between) previously re-extended it, so heartbeats
      // logged after the shift had already ended padded a 1h shift
      // into a >=6h QUALIFIES.
      windowEndMs = ms;
      segmentEndIdx = i;
      segmentClosed = true;
    }
  });
  // Gate/settled/ended/starts come from the same segment, not the whole
  // file: a quality-gate or item-done appended after shift-end (or left
  // over from a previous shift) previously satisfied those checks for a
  // shift that ended with no gate recorded and an item still pending.
  const segmentRows = segmentStartIdx >= 0
    ? rows.slice(segmentStartIdx, segmentEndIdx >= 0 ? segmentEndIdx + 1 : undefined)
    : [];
  const state = replay(segmentRows);
  // The passing gate must judge the shift's final state: a gate OK from
  // early in the night previously qualified a run whose last fix landed
  // hours later and was never gated. Heartbeats after the gate are fine;
  // any item activity after the last gate row makes that verdict stale.
  let lastGateIdx = -1, lastItemIdx = -1, lastGateMs = Number.NaN, lastItemMs = Number.NaN;
  let itemOutsideWindow = false;
  segmentRows.forEach((r, i) => {
    if (r?.kind === "quality-gate") { lastGateIdx = i; lastGateMs = Date.parse(r.ts); }
    else if (r?.kind === "item-start" || r?.kind === "item-done" || r?.kind === "item-human") {
      lastItemIdx = i; lastItemMs = Date.parse(r.ts);
      // Item activity stamped outside the shift window (a fix dated
      // hours before shift-start, its row sitting inside the segment)
      // was not done by this shift; counting it let a night that fixed
      // nothing qualify on a pre-shift item-done. Unparseable stamps
      // cannot prove the work happened in-window either.
      if (!Number.isFinite(lastItemMs) || lastItemMs < windowStartMs ||
          (windowEndMs !== null && lastItemMs > windowEndMs)) itemOutsideWindow = true;
    }
  });
  const inWindow = ms => windowStartMs !== null && ms >= windowStartMs &&
    (windowEndMs === null || ms <= windowEndMs);
  // Row order alone is not freshness: a gate row appended after the last
  // fix but timestamped hours before it (backdated/backfilled) judged a
  // state that did not include that fix, yet still qualified. The gate
  // verdict must also be stamped at or after the last item activity;
  // unparseable stamps cannot prove freshness. It must also fall inside
  // the shift window itself: a gate row sitting before shift-end in the
  // file but stamped days after the shift ended (or before it began, on
  // a no-item night) never judged this shift at all, yet qualified it.
  const gateFresh = !itemOutsideWindow && lastGateIdx > lastItemIdx &&
    Number.isFinite(lastGateMs) && inWindow(lastGateMs) &&
    (lastItemIdx < 0 || (Number.isFinite(lastItemMs) && lastGateMs >= lastItemMs));
  // Coverage stamps come from the segment rows only, not every row whose
  // timestamp falls in the window: heartbeats appended after shift-end
  // but backdated into a silent gap previously filled that gap and
  // qualified a shift nobody was awake for. The same backfill inside the
  // segment (appended just before shift-end, timestamps hours behind the
  // rows above them) also filled the gap, because stamps were sorted:
  // only stamps that advance the segment's clock count as coverage, in
  // file order. A small NTP step backwards is harmless — those rows are
  // skipped until the clock catches up, and the gap is measured from
  // the furthest stamp actually reached in order.
  const stamps = [];
  for (const r of segmentRows) {
    const ms = Date.parse(r?.ts);
    if (Number.isFinite(ms) && inWindow(ms) &&
        (stamps.length === 0 || ms >= stamps[stamps.length - 1])) stamps.push(ms);
  }
  let maxGapMinutesSeen = 0;
  for (let i = 1; i < stamps.length; i++) {
    maxGapMinutesSeen = Math.max(maxGapMinutesSeen, (stamps[i] - stamps[i - 1]) / 60000);
  }
  // Judge the span on the raw duration, not the rounded display value:
  // 359.7 minutes rounds to 6.00h, so checking the rounded number let a
  // run 18 seconds short of six hours report QUALIFIES.
  const spanMs = windowStartMs !== null && windowEndMs !== null && windowEndMs >= windowStartMs
    ? windowEndMs - windowStartMs : 0;
  const spanHours = Math.round((spanMs / 3600000) * 100) / 100;
  const chain = verifyChain(rows);
  const checks = {
    chainIntact: chain.ok,
    // A log with no shift-start is not a shift at all: heartbeats, a gate
    // row and a shift-end alone previously qualified as a >=6h unattended
    // run (starts=0) — evidence of a run that never began.
    started: state.starts >= 1,
    span: spanMs >= minHours * 3600000,
    coverage: stamps.length > 1 && maxGapMinutesSeen <= maxGapMinutes,
    ended: state.ended,
    settled: state.pending.length === 0,
    // The qualify bar is a PASSING gate, not a recorded one: a gate row
    // with status ERROR previously satisfied this check, so a 6h run
    // whose quality gate failed still reported QUALIFIES.
    gatePassing: state.gate === "OK" && gateFresh,
  };
  return {
    ok: Object.values(checks).every(Boolean),
    checks,
    spanHours,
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
    `- Shift started: ${v.starts} start${v.starts === 1 ? "" : "s"} [${mark(v.checks.started)}]`,
    `- Span: ${v.spanHours}h [${mark(v.checks.span)}]`,
    `- Heartbeat coverage: max gap ${v.maxGapMinutes}min [${mark(v.checks.coverage)}]`,
    `- Shift ended cleanly: [${mark(v.checks.ended)}]`,
    `- All started items settled: [${mark(v.checks.settled)}]${v.pending.length ? ` pending=${redactSecrets(v.pending.join(","))}` : ""}`,
    `- Quality gate passing: ${redactSecrets(String(v.gate ?? ""))} [${mark(v.checks.gatePassing)}]`,
    `- Log hash chain: ${v.chain.legacy ? "legacy unhashed log" : v.chain.ok ? `intact (${v.chain.hashed} rows, tip ${v.chain.tip.slice(0, 12)}…)` : `BROKEN at seq ${v.chain.brokenAt}: ${v.chain.reason}`} [${mark(v.checks.chainIntact)}]`,
    `- Pull-the-plug recovery shown: ${v.recovered ? `yes (${v.starts} starts)` : "no"}`,
    `- Items done: ${v.done}; waiting for human: ${v.human}`,
    `- Verdict: ${v.ok ? "QUALIFIES" : "DOES NOT QUALIFY YET"}`,
  ].join("\n") + "\n";
}
