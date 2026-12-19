// Shift runner: ties triage + append-only log + quality gate into one
// unattended pass. Idempotent across pull-the-plug restarts: items already
// done/human in the log are never redone; a fixer that throws routes the
// item to the morning human list instead of crashing the shift.
import { planNight, mergeDecision, morningReport } from "./triage.mjs";
import { openShiftLog, readShiftLog, replay } from "./shiftlog.mjs";

export async function runShift({ issues, qualityGate: rawGate, logPath, fixer, now = () => new Date() }) {
  // Normalize the gate once, like the supervisor: a padded " OK " verbatim
  // made mergeDecision hold the merge while replay trimmed the logged row
  // to OK, so handover could report SAFE TO MERGE against the runner's own
  // NO; a blank/non-string gate logged no status at all. One verdict only.
  const qualityGate = typeof rawGate === "string" && rawGate.trim() ? rawGate.trim() : "UNKNOWN";
  // Validate/plan before opening the log: a malformed issues payload
  // must not leave a dangling shift-start row with no shift-end.
  const plan = planNight(issues);
  const before = replay(readShiftLog(logPath));
  const settled = new Set([...before.done, ...before.human]);
  const log = openShiftLog(logPath, now);
  const startedAt = now().toISOString();
  log.start({ recovered: before.recovered, pending: before.pending });
  let fixed = 0, skipped = 0;
  for (const item of plan.autoFix) {
    if (settled.has(item.key)) { skipped++; continue; }
    log.itemStart(item.key);
    try {
      const detail = fixer ? await fixer(item) : "dry-run: no fixer wired";
      log.itemDone(item.key, String(detail ?? ""));
      fixed++;
    } catch (e) {
      log.itemHuman(item.key, `fixer failed: ${e?.message ?? e}`);
      plan.human.push({ key: item.key, action: "human", reasons: [`fixer failed: ${e?.message ?? e}`] });
    }
    log.heartbeat(`fixed=${fixed} skipped=${skipped}`);
  }
  for (const item of plan.human) {
    if (!settled.has(item.key)) log.itemHuman(item.key, item.reasons.join("; "));
  }
  log.gate(qualityGate);
  const decision = mergeDecision({ qualityGate, plan });
  const endedAt = now().toISOString();
  log.end(decision.reason);
  const state = replay(readShiftLog(logPath));
  return {
    fixed, skipped, decision, state,
    report: morningReport({ startedAt, endedAt, plan, decision, qualityGate }),
  };
}
