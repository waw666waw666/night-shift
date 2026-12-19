// Morning handover: turns the raw shift log into the one page a human
// reads at 9am — what the night crew fixed, what needs a human and why,
// what is still pending, the quality-gate verdict, and whether the run
// itself qualifies as >=6h unattended evidence. Pure function of the log
// rows, so the demo video and the judges see exactly what the log proves.
import { replay } from "./shiftlog.mjs";
import { verifyEvidence } from "./evidence.mjs";

const esc = s => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " ");

export function handoverReport(rows) {
  const state = replay(rows);
  const ev = verifyEvidence(rows);
  const doneDetail = new Map(), humanReason = new Map();
  for (const r of rows) {
    // Same stray non-event rows replay/verifyChain tolerate (null, a
    // number, a bare string): the morning page must render, not crash.
    if (!r || typeof r !== "object" || Array.isArray(r)) continue;
    // Latest verdict wins, text included: a reopen (item-start) or a
    // flip to the other verdict invalidates the previous detail/reason,
    // so a re-settled item never shows stale text from an earlier round.
    // Keyless item rows settle nothing in replay; keep their text out too.
    if (typeof r.key !== "string" || r.key.trim() === "") continue;
    if (r.kind === "item-start") { doneDetail.delete(r.key); humanReason.delete(r.key); }
    if (r.kind === "item-done") { doneDetail.set(r.key, r.detail ?? ""); humanReason.delete(r.key); }
    if (r.kind === "item-human") { humanReason.set(r.key, r.reason ?? ""); doneDetail.delete(r.key); }
  }
  const lines = [
    `# Night Shift handover`,
    ``,
    `- Window: ${state.firstTs ?? "n/a"} -> ${state.lastTs ?? "n/a"} (${state.spanHours}h, ${state.starts} start${state.starts === 1 ? "" : "s"}${ev.recovered ? ", pull-the-plug recovery shown" : ""})`,
    `- Quality gate: ${state.gate}`,
    `- Unattended evidence: ${ev.ok ? "QUALIFIES" : "DOES NOT QUALIFY YET"} (max heartbeat gap ${ev.maxGapMinutes}min)`,
    ``,
    `## Fixed overnight (${state.done.length})`,
  ];
  if (!state.done.length) lines.push(`- (none)`);
  for (const k of state.done) lines.push(`- ${esc(k)}${doneDetail.get(k) ? ` — ${esc(doneDetail.get(k))}` : ""}`);
  lines.push(``, `## Needs a human (${state.human.length})`);
  if (!state.human.length) lines.push(`- (none)`);
  for (const k of state.human) lines.push(`- ${esc(k)}${humanReason.get(k) ? ` — ${esc(humanReason.get(k))}` : ""}`);
  lines.push(``, `## Still pending (${state.pending.length})`);
  if (!state.pending.length) lines.push(`- (none)`);
  for (const k of state.pending) lines.push(`- ${esc(k)}`);
  // SAFE needs more than a green gate and nothing pending: the shift
  // must actually be over (a mid-shift page would bless a branch the
  // crew is still writing to) and something must have been fixed
  // (an empty night has nothing to merge — same bar as triage's
  // mergeDecision, which refuses when there is no auto-fix work).
  const blockers = [];
  if (state.gate !== "OK") blockers.push(`gate ${state.gate}`);
  if (state.pending.length) blockers.push(`${state.pending.length} pending`);
  if (!state.ended) blockers.push("shift not ended");
  if (!state.done.length) blockers.push("nothing fixed overnight");
  lines.push(``, blockers.length === 0
    ? `Merge decision: SAFE TO MERGE (gate OK, nothing pending, shift ended).`
    : `Merge decision: DO NOT MERGE (${blockers.join(", ")}).`);
  return lines.join("\n") + "\n";
}
