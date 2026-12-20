// Append-only shift log: the >=6h unattended-run evidence and the
// pull-the-plug recovery record. Every event is one JSON line, flushed
// immediately, so killing the process loses at most the in-flight event.
// On restart, replay() rebuilds state: finished items are never redone,
// items started but not finished go back to pending.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { redactSecrets } from "./redact.mjs";

// Tamper-evident chain: each row carries seq/prev/hash where
// hash = sha256(prev + canonical row without hash). Editing, deleting or
// reordering any hashed row breaks verifyChain at that point, so the >=6h
// evidence log cannot be quietly rewritten after the fact. Restarting
// resumes the chain from the last hashed row already on disk.
export const GENESIS = "0".repeat(64);
const canonical = (row) => JSON.stringify(Object.fromEntries(
  Object.entries(row).filter(([k]) => k !== "hash").sort(([a], [b]) => a < b ? -1 : 1)));
export const rowHash = (row) =>
  createHash("sha256").update(row.prev + "\n" + canonical(row)).digest("hex");

export function verifyChain(rows) {
  let prev = GENESIS, seq = 0, hashed = 0;
  for (const r of rows) {
    // A non-object row (a stray `null`/number line in the file) is not a
    // legacy row: it breaks the chain instead of crashing the verifier.
    if (!r || typeof r !== "object" || Array.isArray(r)) {
      return { ok: false, hashed, brokenAt: seq, reason: "non-object row" };
    }
    if (r.hash === undefined) {
      if (hashed) return { ok: false, hashed, brokenAt: seq, reason: "unhashed row after hashed rows" };
      continue; // legacy pre-chain rows
    }
    if (r.prev !== prev) return { ok: false, hashed, brokenAt: seq, reason: "prev mismatch (deleted/reordered row)" };
    if (r.seq !== seq) return { ok: false, hashed, brokenAt: seq, reason: "seq mismatch" };
    if (rowHash(r) !== r.hash) return { ok: false, hashed, brokenAt: seq, reason: "hash mismatch (row edited)" };
    prev = r.hash; seq++; hashed++;
  }
  return { ok: true, hashed, legacy: hashed === 0, tip: hashed ? prev : null };
}

export function openShiftLog(path, now = () => new Date()) {
  // A clock that goes invalid mid-shift must not crash append() with
  // RangeError and lose the evidence row: reuse the last valid stamp
  // (or wall-clock time if none yet) so the log stays writable.
  let lastStamp = null;
  const stamp = () => {
    let t;
    try { t = now()?.getTime?.(); } catch { t = Number.NaN; } // throwing clock: reuse last stamp
    if (Number.isFinite(t)) lastStamp = new Date(t).toISOString();
    return lastStamp ?? new Date().toISOString();
  };
  const prior = readShiftLog(path).filter(r => r.hash !== undefined);
  let seq = prior.length;
  let prev = prior.length ? prior[prior.length - 1].hash : GENESIS;
  // Redact before hashing/writing: error details can carry live tokens
  // (model/Sonar API failures), and this log is the shareable evidence.
  // Chain fields (prev/hash) are added after, so they stay intact.
  const scrub = (v) => typeof v === "string" ? redactSecrets(v)
    : Array.isArray(v) ? v.map(scrub)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x)]))
      : v;
  function append(event) {
    const row = { ts: stamp(), ...scrub(event), seq, prev };
    row.hash = rowHash(row);
    appendFileSync(path, JSON.stringify(row) + "\n");
    prev = row.hash; seq++;
    return row;
  }
  return {
    path,
    start: (meta = {}) => append({ kind: "shift-start", ...meta }),
    heartbeat: (note = "") => append({ kind: "heartbeat", note }),
    itemStart: (key) => append({ kind: "item-start", key }),
    itemDone: (key, detail = "") => append({ kind: "item-done", key, detail }),
    itemHuman: (key, reason = "") => append({ kind: "item-human", key, reason }),
    gate: (status) => append({ kind: "quality-gate", status }),
    end: (summary = "") => append({ kind: "shift-end", summary }),
  };
}

export function readShiftLog(path) {
  if (!existsSync(path)) return [];
  const rows = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      // Valid JSON that is not an event object (`null`, a number, a bare
      // string) carries no event: skip it like a torn line so replay and
      // chain-resume never dereference it.
      if (row && typeof row === "object" && !Array.isArray(row)) rows.push(row);
    } catch { /* torn last line from a hard kill: skip it, keep the rest */ }
  }
  return rows;
}

// Rebuild state after a restart (pull-the-plug): done/human items are
// settled, started-but-unsettled items return to pending exactly once.
// Item events without a usable key (missing, blank, or non-string — a
// writer bug or a hand-edited legacy row) settle nothing: counting a
// keyless item-done as a fix would inflate done and could let handover
// report SAFE TO MERGE on a night where nothing identifiable was fixed,
// and a keyless item-start would park an undefined pending forever.
const validKey = (k) => typeof k === "string" && k.trim() !== "";

export function replay(rows) {
  const done = new Set(), human = new Set(), started = new Set();
  let starts = 0, lastTs = null, firstTs = null, gate = "UNKNOWN", ended = false;
  let firstMs = Infinity, lastMs = -Infinity;
  for (const r of rows) {
    if (!r || typeof r !== "object") continue; // stray non-event row: no state
    // Window/span come from the earliest/latest parseable stamp, not the
    // first/last rows: a clock step backwards mid-shift (NTP correction)
    // otherwise shrinks or negates the span, and one unparseable ts makes
    // spanHours NaN — while verifyEvidence's heartbeat coverage already
    // judges the sorted valid stamps. Keep the two verdicts consistent.
    const ms = Date.parse(r.ts);
    if (Number.isFinite(ms)) {
      if (ms < firstMs) { firstMs = ms; firstTs = r.ts; }
      if (ms > lastMs) { lastMs = ms; lastTs = r.ts; }
    }
    if (r.kind === "shift-start") {
      starts++;
      // A new shift supersedes the previous shift's ending/gate: without
      // this reset, a second shift still running (or ended without its
      // own gate row) inherits ended=true / gate=OK from the first, and
      // handover/evidence bless a branch the crew is still writing to.
      ended = false;
      gate = "UNKNOWN";
    }
    else if (r.kind === "item-start" && validKey(r.key)) {
      // Trim to the identity triage/settled use: a padded " A " start
      // settled by an unpadded "A" done (or vice versa, e.g. a legacy
      // hand-written row) is one item, not a pending ghost + a fix.
      const key = r.key.trim();
      started.add(key);
      // A restart reopens the item: a fix being reworked (or a human-routed
      // item retried) is pending again until it settles anew. Without this,
      // replay kept it in done/human, so handover/evidence reported nothing
      // pending and could bless a branch still being written to.
      done.delete(key); human.delete(key);
    }
    // Last settlement wins: an item first done then routed to a human
    // (rolled back) must not still count as fixed, and one first routed
    // to a human then fixed on retry must not still wait for a human.
    // Without this, handover lists it on both sides and can report
    // SAFE TO MERGE on a fix that no longer stands.
    else if (r.kind === "item-done" && validKey(r.key)) { const key = r.key.trim(); done.add(key); human.delete(key); }
    else if (r.kind === "item-human" && validKey(r.key)) { const key = r.key.trim(); human.add(key); done.delete(key); }
    // A gate row without a usable status (missing, blank, or non-string —
    // a writer bug or hand-edited legacy row) records no verdict: taking
    // it verbatim left gate=undefined, which evidence counted as
    // "gate recorded" (undefined !== "UNKNOWN") and handover printed raw.
    else if (r.kind === "quality-gate") {
      gate = typeof r.status === "string" && r.status.trim() !== "" ? r.status.trim() : "UNKNOWN";
    }
    else if (r.kind === "shift-end") ended = true;
  }
  const pending = [...started].filter(k => !done.has(k) && !human.has(k));
  const spanMs = firstTs && lastTs ? lastMs - firstMs : 0;
  return {
    starts, ended, gate, firstTs, lastTs,
    done: [...done], human: [...human], pending,
    spanHours: Math.round((spanMs / 3600000) * 100) / 100,
    meetsSixHours: spanMs >= 6 * 3600000,
    recovered: starts > 1 && !ended || pending.length > 0,
  };
}
