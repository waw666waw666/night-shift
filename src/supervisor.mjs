// Long-run supervisor: the loop that actually sustains a >=6h unattended
// shift. Polls for new SonarQube issues on an interval, triages and fixes
// what is safe, routes the rest to the morning human list, heartbeats every
// poll so the evidence log has no silent gap, and records the quality gate
// each cycle. A failed poll (network, Sonar down) never crashes the shift:
// it heartbeats the failure and retries next cycle. Settled items are never
// redone, including across a pull-the-plug restart (state is replayed from
// the append-only log before the first poll). Clock and sleep are injectable
// so a full 6h shift is testable in milliseconds.
import { planNight } from "./triage.mjs";
import { openShiftLog, readShiftLog, replay } from "./shiftlog.mjs";

const realSleep = ms => new Promise(r => setTimeout(r, ms));

export async function superviseShift({
  logPath,
  fetchIssues,
  fetchGate = async () => "UNKNOWN",
  fixer,
  durationMs = 6 * 3600000,
  pollMs = 15 * 60000,
  now = () => new Date(),
  sleep = realSleep,
  maxPolls = Infinity,
  signal = undefined,
  fixerTimeoutMs = 10 * 60000,
  pollTimeoutMs = 5 * 60000,
}) {
  // Injected collaborators must actually be callable: a non-function
  // fetchIssues would otherwise fail every poll as a fake "Sonar down"
  // heartbeat for the whole shift, a non-function fixer would route
  // every item to human as a fake fixer failure, and a non-function
  // fetchGate would silently degrade to UNKNOWN forever. Reject bad
  // wiring up front, before the evidence log opens. fixer is optional
  // (undefined = dry-run), so only a provided non-function is an error.
  if (typeof logPath !== "string" || !logPath) {
    throw new Error("logPath must be a non-empty string");
  }
  if (typeof fetchIssues !== "function") {
    throw new Error("fetchIssues must be a function");
  }
  for (const [name, fn] of [["fetchGate", fetchGate], ["now", now], ["sleep", sleep]]) {
    if (typeof fn !== "function") throw new Error(`${name} must be a function`);
  }
  if (fixer !== undefined && typeof fixer !== "function") {
    throw new Error("fixer must be a function");
  }
  // A NaN durationMs would make the deadline NaN: remainingMs never
  // compares <= 0 and sleep(NaN) resolves immediately, so the shift
  // would busy-poll Sonar forever instead of ending. Reject non-finite
  // or non-positive timing up front, same as the timeout options.
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    throw new Error(`durationMs must be a positive number, got: ${durationMs}`);
  }
  if (!Number.isFinite(pollMs) || pollMs <= 0) {
    throw new Error(`pollMs must be a positive number, got: ${pollMs}`);
  }
  if (!Number.isFinite(fixerTimeoutMs) || fixerTimeoutMs <= 0) {
    throw new Error(`fixerTimeoutMs must be a positive number, got: ${fixerTimeoutMs}`);
  }
  if (!Number.isFinite(pollTimeoutMs) || pollTimeoutMs <= 0) {
    throw new Error(`pollTimeoutMs must be a positive number, got: ${pollTimeoutMs}`);
  }
  // maxPolls NaN would never compare polls >= NaN, and 0/negative still
  // ran one poll: only Infinity (duration-bound) or a positive integer
  // is a meaningful cap.
  if (!(maxPolls === Infinity || (Number.isInteger(maxPolls) && maxPolls > 0))) {
    throw new Error(`maxPolls must be Infinity or a positive integer, got: ${maxPolls}`);
  }
  // An invalid clock is the same busy-poll trap as NaN durationMs:
  // deadline/remaining become NaN, sleep(NaN) resolves immediately, and
  // log timestamps corrupt. Reject before opening the evidence log.
  // A throwing clock is the same trap as an invalid one, and worse:
  // stamp() inside the log would throw on every append, crashing the
  // shift with no shift-end row. Read the clock through a guard so a
  // throw is treated exactly like an invalid Date everywhere below.
  const safeNowMs = () => { try { return now()?.getTime?.(); } catch { return Number.NaN; } };
  const startMs0 = safeNowMs();
  if (!Number.isFinite(startMs0)) {
    throw new Error("now() must return a valid Date");
  }
  // A malformed signal (plain object, string) would only blow up inside
  // sleepOrStop's addEventListener and be misreported as a sleep failure
  // ending the shift. Reject it up front, before the evidence log opens.
  if (signal !== undefined &&
      (typeof signal?.aborted !== "boolean" || typeof signal?.addEventListener !== "function")) {
    throw new Error("signal must be an AbortSignal");
  }
  // Poll deadline: the Sonar client times out its own requests, but an
  // injected fetchIssues/fetchGate that hangs (dead socket, wedged proxy)
  // would stall the loop past the 30min evidence heartbeat limit with no
  // failure row and no retry. Race both fetches against pollTimeoutMs:
  // a hung issue fetch becomes a normal poll failure (heartbeat + retry
  // next cycle); a hung gate fetch degrades to UNKNOWN so items already
  // settled this poll are not misreported as a failed poll.
  const withPollTimeout = async (label, fn) => {
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(fn),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`${label} timed out after ${pollTimeoutMs}ms`)),
            pollTimeoutMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  // Per-item fixer deadline: the proposer/verify layers time out their own
  // calls, but a hung fixer as a whole would stall the poll loop past the
  // 30min evidence heartbeat limit and freeze the whole shift on one item.
  // On timeout the item routes to the human list and the shift moves on;
  // the abandoned promise may still settle later, but its result is
  // discarded (settled set already contains the key).
  const runFixer = async (item) => {
    let timer;
    try {
      return await Promise.race([
        Promise.resolve().then(() => fixer(item)),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error(`fixer timed out after ${fixerTimeoutMs}ms`)),
            fixerTimeoutMs,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  const before = replay(readShiftLog(logPath));
  const settled = new Set([...before.done, ...before.human]);
  const log = openShiftLog(logPath, now);
  const startMsRaw = safeNowMs();
  const startMs = Number.isFinite(startMsRaw) ? startMsRaw : startMs0;
  const deadlineMs = startMs + durationMs;
  log.start({ recovered: before.recovered, pending: before.pending, durationMs, pollMs });
  let polls = 0, fixed = 0, routed = 0, pollFailures = 0, gate = "UNKNOWN", stopped = false;
  // Interruptible sleep: an abort (SIGINT/SIGTERM via main) ends the shift
  // between polls instead of waiting out the poll interval, and the log
  // still gets its shift-end row so evidence/handover stay truthful.
  const sleepOrStop = async (ms) => {
    if (!signal) return sleep(ms);
    if (signal.aborted) return;
    await Promise.race([
      sleep(ms),
      new Promise(r => signal.addEventListener("abort", r, { once: true })),
    ]);
  };
  for (;;) {
    if (signal?.aborted) { stopped = true; break; }
    polls++;
    try {
      const issues = await withPollTimeout("fetchIssues", fetchIssues);
      // No `?? []` here: a null/undefined fetch result is a broken poll,
      // not an empty night. planNight throws, the catch below heartbeats
      // the failure and retries next cycle — same loud-fail rule as a
      // non-array Sonar payload.
      const plan = planNight(issues);
      for (const item of plan.autoFix) {
        if (settled.has(item.key)) continue;
        log.itemStart(item.key);
        try {
          const detail = fixer ? await runFixer(item) : "dry-run: no fixer wired";
          log.itemDone(item.key, String(detail ?? ""));
          fixed++;
        } catch (e) {
          log.itemHuman(item.key, `fixer failed: ${e?.message ?? e}`);
          routed++;
        }
        settled.add(item.key);
      }
      for (const item of plan.human) {
        if (settled.has(item.key)) continue;
        log.itemHuman(item.key, item.reasons.join("; "));
        settled.add(item.key);
        routed++;
      }
      // A non-string gate (object/null/number from a malformed client)
      // would land in the log as-is and heartbeat as [object Object],
      // corrupting the quality-gate evidence: degrade to UNKNOWN, same
      // as a hung/failed gate fetch.
      const rawGate = await withPollTimeout("fetchGate", fetchGate).catch(() => "UNKNOWN");
      // Trim before recording: a padded " OK " from a client would
      // otherwise land in the log/heartbeat verbatim and disagree with
      // replay's trimmed verdict (and triage's strict gate === "OK").
      gate = typeof rawGate === "string" && rawGate.trim() ? rawGate.trim() : "UNKNOWN";
      log.gate(gate);
      log.heartbeat(`poll=${polls} seen=${plan.total} fixed=${fixed} routed=${routed} gate=${gate}`);
    } catch (e) {
      pollFailures++;
      log.heartbeat(`poll=${polls} FAILED: ${e?.message ?? e}; retrying next cycle`);
    }
    const nowMs = safeNowMs();
    if (!Number.isFinite(nowMs)) {
      // Clock broke mid-shift: end with a truthful heartbeat instead of
      // busy-polling on NaN remaining time forever.
      log.heartbeat(`poll=${polls} clock invalid, ending shift`);
      break;
    }
    const remainingMs = deadlineMs - nowMs;
    if (remainingMs <= 0 || polls >= maxPolls) break;
    try {
      await sleepOrStop(Math.min(pollMs, remainingMs));
    } catch (e) {
      // A failing sleep (timer subsystem error, injected clock fault)
      // must not crash the shift with a dangling shift-start and no
      // shift-end row: heartbeat the failure and end truthfully, same
      // as the invalid-clock path above.
      log.heartbeat(`poll=${polls} sleep failed: ${e?.message ?? e}; ending shift`);
      break;
    }
    if (signal?.aborted) { stopped = true; log.heartbeat(`poll=${polls} stop requested`); break; }
    const afterSleepMs = safeNowMs();
    if (!Number.isFinite(afterSleepMs)) {
      log.heartbeat(`poll=${polls} clock invalid, ending shift`);
      break;
    }
    if (afterSleepMs >= deadlineMs) {
      // Final heartbeat at the deadline so the log span covers the full
      // window even when the last poll finished early.
      log.heartbeat(`poll=${polls} deadline reached`);
      break;
    }
  }
  log.end(`polls=${polls} fixed=${fixed} routed=${routed} pollFailures=${pollFailures} gate=${gate}${stopped ? " stopped=signal" : ""}`);
  const rows = readShiftLog(logPath);
  return { polls, fixed, routed, pollFailures, gate, stopped, state: replay(rows), rows };
}
