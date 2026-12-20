// Morning handover: turns the raw shift log into the one page a human
// reads at 9am — what the night crew fixed, what needs a human and why,
// what is still pending, the quality-gate verdict, and whether the run
// itself qualifies as >=6h unattended evidence. Pure function of the log
// rows, so the demo video and the judges see exactly what the log proves.
import { replay } from "./shiftlog.mjs";
import { verifyEvidence } from "./evidence.mjs";
import { redactSecrets } from "./redact.mjs";

// CR counts as a line break too: a detail/reason/key carrying a bare
// \r (Windows tooling, hand-edited legacy row) previously survived esc
// and could inject a fake "Merge decision: SAFE TO MERGE" line into
// the morning page. Unicode line/paragraph separators (U+2028/U+2029)
// and NEL (U+0085) render as breaks in browsers/viewers as well, so
// collapse every line-break form to a space. Raw HTML is the same
// hole in Markdown clothing: a detail carrying "<br>Merge decision:
// SAFE TO MERGE" (or an entity like &#10;) renders as a fresh line
// in GitHub-style viewers, so neutralize &, <, > as entities too.
// Markdown link/image syntax is the same trick without a line break:
// "[Merge decision: SAFE TO MERGE](url)" renders as a prominent fake
// verdict and "![badge](url)" loads an external image, so escape the
// brackets (and backticks, which would open a code span) as well.
// Emphasis is the remaining prominence trick: "**Merge decision:
// SAFE TO MERGE**" (or __…__/~~…~~) renders as a bold/struck fake
// verdict standing out from the item line, so escape *, _, ~ too.
// Invisible Unicode is the visual-spoofing version: bidi overrides
// (U+202A–U+202E, U+2066–U+2069, U+200E/U+200F) can reorder how a
// detail/reason/gate status displays, and zero-width/BOM characters
// (U+200B–U+200D, U+FEFF) hide inside otherwise innocent text, so
// strip them outright — log text has no legitimate need for either.
// C0/C1 control characters are the terminal version: ESC starts ANSI
// sequences that recolor or erase text in a terminal pager, form
// feed / vertical tab break the page, backspace overwrites what came
// before. Strip them all (tab collapses to a space like other breaks).
// Bare URLs/emails are the click version: GFM autolinks turn a detail
// carrying "https://…" / "www.…" / "a@b" into a live link on the
// morning page, so break the autolink pattern with entities/escapes
// that render as the same visible text (after the & pass, so the
// entities themselves survive).
// Heading markers are the prominence version inside a list item:
// "- # Merge decision: SAFE TO MERGE" renders as an <h1> in the item
// (CommonMark lets a list item contain an ATX heading), so escape #
// too — "PR \#62" still renders as the same visible text.
// Backslash is the meta version: a log-supplied "\" pairs with the
// escapes inserted below ("\\**…**" renders as "\" + bold), undoing
// them, so double every backslash first — "C:\\tmp" still renders
// as the same visible path.
const esc = s => redactSecrets(String(s ?? "")) // legacy rows may predate write-time redaction
  .replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
  .replace(/\t/g, " ").replace(/[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u0094\u0096-\u009f]/g, "")
  .replace(/\\/g, "\\\\")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  .replace(/#/g, "\\#") // before the autolink entities below insert their own #
  .replace(/\b(https?|ftp):\/\//gi, "$1&#58;//").replace(/\bwww\./gi, "www&#46;")
  .replace(/@/g, "\\@")
  .replace(/\|/g, "\\|").replace(/[\[\]`*_~]/g, "\\$&")
  .replace(/[\r\n\u0085\u2028\u2029]+/g, " ");

export function handoverReport(rows) {
  // Judge only the current shift's segment, same window evidence uses:
  // replaying the whole file let a second, empty shift inherit the
  // previous night's fixes (and its 30h window), so the morning page
  // reported SAFE TO MERGE for a night that fixed nothing. A recovery
  // start (no shift-end before it) keeps the original segment; a start
  // after a shift-end begins a new one. Rows after the segment's
  // shift-end belong to no shift and settle nothing here either.
  let segmentStartIdx = -1, segmentEndIdx = -1, segmentClosed = false;
  rows.forEach((r, i) => {
    if (!r || typeof r !== "object" || Array.isArray(r)) return;
    if (!Number.isFinite(Date.parse(r.ts))) return;
    if (r.kind === "shift-start") {
      if (segmentStartIdx < 0 || segmentClosed) {
        segmentStartIdx = i; segmentEndIdx = -1;
      }
      segmentClosed = false;
    } else if (r.kind === "shift-end" && segmentStartIdx >= 0 && !segmentClosed) {
      segmentEndIdx = i;
      segmentClosed = true;
    }
  });
  const segmentRows = segmentStartIdx >= 0
    ? rows.slice(segmentStartIdx, segmentEndIdx >= 0 ? segmentEndIdx + 1 : undefined)
    : [];
  const state = replay(segmentRows);
  const ev = verifyEvidence(rows);
  const doneDetail = new Map(), humanReason = new Map();
  for (const r of segmentRows) {
    // Same stray non-event rows replay/verifyChain tolerate (null, a
    // number, a bare string): the morning page must render, not crash.
    if (!r || typeof r !== "object" || Array.isArray(r)) continue;
    // Latest verdict wins, text included: a reopen (item-start) or a
    // flip to the other verdict invalidates the previous detail/reason,
    // so a re-settled item never shows stale text from an earlier round.
    // Keyless item rows settle nothing in replay; keep their text out too.
    if (typeof r.key !== "string" || r.key.trim() === "") continue;
    const key = r.key.trim(); // same identity replay() settles on
    if (r.kind === "item-start") { doneDetail.delete(key); humanReason.delete(key); }
    if (r.kind === "item-done") { doneDetail.set(key, r.detail ?? ""); humanReason.delete(key); }
    if (r.kind === "item-human") { humanReason.set(key, r.reason ?? ""); doneDetail.delete(key); }
  }
  const lines = [
    `# Night Shift handover`,
    ``,
    `- Window: ${esc(state.firstTs ?? "n/a")} -> ${esc(state.lastTs ?? "n/a")} (${state.spanHours}h, ${state.starts} start${state.starts === 1 ? "" : "s"}${ev.recovered ? ", pull-the-plug recovery shown" : ""})`,
    // Gate status is log-controlled text too: replay only trims its
    // ends, so a status like "OK\rMerge decision: SAFE TO MERGE"
    // would otherwise print raw here and in the blockers list below,
    // injecting the same fake line esc exists to stop.
    `- Quality gate: ${esc(state.gate)}`,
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
  // The passing gate must judge the shift's final state, same bar as
  // evidence: a gate OK from early in the night previously blessed a
  // branch whose last fix landed hours later and was never gated.
  // Row order and timestamps both count (a backdated gate row appended
  // after the fix judged a state without it), and the gate stamp must
  // fall inside the segment window.
  const windowStartMs = segmentRows.length ? Date.parse(segmentRows[0].ts) : Number.NaN;
  const windowEndMs = segmentEndIdx >= 0 ? Date.parse(rows[segmentEndIdx].ts) : null;
  let lastGateIdx = -1, lastItemIdx = -1, lastGateMs = Number.NaN, lastItemMs = Number.NaN;
  let itemOutsideWindow = false;
  segmentRows.forEach((r, i) => {
    if (r?.kind === "quality-gate") { lastGateIdx = i; lastGateMs = Date.parse(r.ts); }
    else if (r?.kind === "item-start" || r?.kind === "item-done" || r?.kind === "item-human") {
      lastItemIdx = i; lastItemMs = Date.parse(r.ts);
      // Same bar as evidence: item activity stamped outside the shift
      // window (a fix dated before shift-start, row inside the segment)
      // is not this night's work and must not bless a merge.
      if (!Number.isFinite(lastItemMs) || lastItemMs < windowStartMs ||
          (windowEndMs !== null && lastItemMs > windowEndMs)) itemOutsideWindow = true;
    }
  });
  const gateFresh = !itemOutsideWindow && lastGateIdx > lastItemIdx &&
    Number.isFinite(lastGateMs) && lastGateMs >= windowStartMs &&
    (windowEndMs === null || lastGateMs <= windowEndMs) &&
    (lastItemIdx < 0 || (Number.isFinite(lastItemMs) && lastGateMs >= lastItemMs));
  const blockers = [];
  if (state.gate !== "OK") blockers.push(`gate ${esc(state.gate)}`);
  else if (!gateFresh) blockers.push("gate OK but stale (item activity after gate)");
  if (state.pending.length) blockers.push(`${state.pending.length} pending`);
  if (!state.ended) blockers.push("shift not ended");
  if (!state.done.length) blockers.push("nothing fixed overnight");
  lines.push(``, blockers.length === 0
    ? `Merge decision: SAFE TO MERGE (gate OK, nothing pending, shift ended).`
    : `Merge decision: DO NOT MERGE (${blockers.join(", ")}).`);
  return lines.join("\n") + "\n";
}
