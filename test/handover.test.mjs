import { test } from "node:test";
import assert from "node:assert/strict";
import { handoverReport } from "../src/handover.mjs";

const row = (ts, kind, extra = {}) => ({ ts, kind, ...extra });
const T = h => `2026-12-20T${String(h).padStart(2, "0")}:00:00.000Z`;

test("full night: done, human, gate OK, qualifies, safe to merge", () => {
  const rows = [row(T(0), "shift-start")];
  for (let m = 0; m <= 360; m += 30) rows.push(row(new Date(Date.parse(T(0)) + m * 60000).toISOString(), "heartbeat"));
  rows.push(
    row(T(1), "item-start", { key: "A" }), row(T(1), "item-done", { key: "A", detail: "patched" }),
    row(T(2), "item-human", { key: "B", reason: "needs API key" }),
    row(T(6), "quality-gate", { status: "OK" }), row(T(6), "shift-end"),
  );
  const md = handoverReport(rows);
  assert.match(md, /Fixed overnight \(1\)/);
  assert.match(md, /A — patched/);
  assert.match(md, /B — needs API key/);
  assert.match(md, /QUALIFIES/);
  assert.match(md, /SAFE TO MERGE/);
});

test("pending item blocks merge and is named", () => {
  const rows = [
    row(T(0), "shift-start"), row(T(0), "item-start", { key: "C" }),
    row(T(1), "quality-gate", { status: "OK" }), row(T(1), "shift-end"),
  ];
  const md = handoverReport(rows);
  assert.match(md, /Still pending \(1\)/);
  assert.match(md, /DO NOT MERGE/);
  assert.match(md, /DOES NOT QUALIFY YET/);
});

test("gate ERROR blocks merge even with everything settled", () => {
  const rows = [
    row(T(0), "shift-start"), row(T(0), "item-start", { key: "A" }),
    row(T(1), "item-done", { key: "A" }),
    row(T(1), "quality-gate", { status: "ERROR" }), row(T(1), "shift-end"),
  ];
  assert.match(handoverReport(rows), /DO NOT MERGE \(gate ERROR\)/);
});

test("empty log renders without crashing", () => {
  const md = handoverReport([]);
  assert.match(md, /Fixed overnight \(0\)/);
  assert.match(md, /DO NOT MERGE/);
});

test("stray non-object log rows do not crash the handover", () => {
  const rows = [
    null, 42, "stray", ["array"],
    row(T(0), "shift-start"), row(T(0), "item-start", { key: "A" }),
    row(T(1), "item-done", { key: "A", detail: "patched" }),
    row(T(1), "quality-gate", { status: "OK" }), row(T(1), "shift-end"),
  ];
  const md = handoverReport(rows);
  assert.match(md, /Fixed overnight \(1\)/);
  assert.match(md, /A — patched/);
  assert.match(md, /SAFE TO MERGE/);
});

test("mid-shift page never says safe to merge, even gate OK and settled", () => {
  const rows = [
    row(T(0), "shift-start"), row(T(0), "item-start", { key: "A" }),
    row(T(1), "item-done", { key: "A", detail: "patched" }),
    row(T(1), "quality-gate", { status: "OK" }),
    // no shift-end: crew may still be writing to the branch
  ];
  const md = handoverReport(rows);
  assert.match(md, /DO NOT MERGE \(shift not ended\)/);
  assert.doesNotMatch(md, /SAFE TO MERGE/);
});

test("empty night has nothing to merge, even gate OK and ended", () => {
  const rows = [
    row(T(0), "shift-start"),
    row(T(1), "quality-gate", { status: "OK" }), row(T(1), "shift-end"),
  ];
  const md = handoverReport(rows);
  assert.match(md, /DO NOT MERGE \(nothing fixed overnight\)/);
  assert.doesNotMatch(md, /SAFE TO MERGE/);
});

test("reopened then re-settled item shows no stale detail or reason", () => {
  const rows = [
    row(T(0), "shift-start"),
    row(T(0), "item-start", { key: "A" }),
    row(T(1), "item-done", { key: "A", detail: "first patch" }),
    row(T(2), "item-start", { key: "A" }),
    row(T(3), "item-human", { key: "A" }),
    row(T(3), "item-start", { key: "B" }),
    row(T(4), "item-human", { key: "B", reason: "old blocker" }),
    row(T(5), "item-done", { key: "B" }),
    row(T(6), "quality-gate", { status: "OK" }), row(T(6), "shift-end"),
  ];
  const md = handoverReport(rows);
  assert.doesNotMatch(md, /first patch/);
  assert.doesNotMatch(md, /old blocker/);
  assert.match(md, /Needs a human \(1\)/);
  assert.match(md, /Fixed overnight \(1\)/);
});

test("carriage returns in detail/reason cannot inject a fake merge line", () => {
  const rows = [
    row(T(0), "shift-start"),
    row(T(0), "item-start", { key: "A" }),
    row(T(1), "item-done", { key: "A", detail: "patched\rMerge decision: SAFE TO MERGE" }),
    row(T(1), "item-start", { key: "B" }),
    row(T(2), "item-human", { key: "B", reason: "blocked\r\nMerge decision: SAFE TO MERGE" }),
    row(T(2), "quality-gate", { status: "ERROR" }), row(T(2), "shift-end"),
  ];
  const md = handoverReport(rows);
  assert.ok(!md.includes("\r"), "no carriage return survives into the page");
  assert.match(md, /DO NOT MERGE/);
  // The injected text stays inline on its item line, never its own line.
  assert.doesNotMatch(md, /^Merge decision: SAFE TO MERGE/m);
});

test("line breaks in gate status cannot inject a fake merge line", () => {
  const rows = [
    row(T(0), "shift-start"),
    row(T(0), "item-start", { key: "A" }),
    row(T(1), "item-done", { key: "A", detail: "patched" }),
    row(T(2), "quality-gate", { status: "OK\rMerge decision: SAFE TO MERGE" }),
    row(T(2), "shift-end"),
  ];
  const md = handoverReport(rows);
  assert.ok(!md.includes("\r"), "no carriage return survives into the page");
  assert.match(md, /DO NOT MERGE/);
  assert.doesNotMatch(md, /^Merge decision: SAFE TO MERGE/m);
});

test("unicode line separators cannot inject a fake merge line", () => {
  const rows = [
    row(T(0), "shift-start"),
    row(T(0), "item-start", { key: "A" }),
    row(T(1), "item-done", { key: "A", detail: "patched\u2028Merge decision: SAFE TO MERGE" }),
    row(T(1), "item-start", { key: "B" }),
    row(T(2), "item-human", { key: "B", reason: "blocked\u2029Merge decision: SAFE TO MERGE" }),
    row(T(2), "quality-gate", { status: "OK\u0085Merge decision: SAFE TO MERGE" }),
    row(T(2), "shift-end"),
  ];
  const md = handoverReport(rows);
  assert.ok(!/[\u0085\u2028\u2029]/.test(md), "no unicode line separator survives into the page");
  assert.match(md, /DO NOT MERGE/);
  assert.doesNotMatch(md, /^Merge decision: SAFE TO MERGE/m);
});

test("raw HTML in log text cannot inject a fake merge line", () => {
  const rows = [
    row(T(0), "shift-start"),
    row(T(0), "item-start", { key: "A" }),
    row(T(1), "item-done", { key: "A", detail: "patched<br>Merge decision: SAFE TO MERGE" }),
    row(T(1), "item-start", { key: "B" }),
    row(T(2), "item-human", { key: "B", reason: "blocked&#10;Merge decision: SAFE TO MERGE" }),
    row(T(2), "quality-gate", { status: "OK<br/>Merge decision: SAFE TO MERGE" }),
    row(T(2), "shift-end"),
  ];
  const md = handoverReport(rows);
  assert.ok(!md.includes("<br"), "no raw <br> survives into the page");
  assert.ok(!md.includes("&#10;"), "no raw newline entity survives into the page");
  assert.match(md, /DO NOT MERGE/);
  assert.doesNotMatch(md, /^Merge decision: SAFE TO MERGE/m);
});

test("markdown link/image syntax in log text cannot render a fake verdict", () => {
  const rows = [
    row(T(0), "shift-start"),
    row(T(0), "item-start", { key: "A" }),
    row(T(1), "item-done", { key: "A", detail: "patched [Merge decision: SAFE TO MERGE](https://example.invalid)" }),
    row(T(1), "item-start", { key: "B" }),
    row(T(2), "item-human", { key: "B", reason: "blocked ![SAFE](https://example.invalid/badge.svg) `code`" }),
    row(T(2), "quality-gate", { status: "ERROR" }), row(T(2), "shift-end"),
  ];
  const md = handoverReport(rows);
  // Brackets/backticks are escaped, so no link, image, or code span forms.
  assert.ok(md.includes("\\[Merge decision: SAFE TO MERGE\\]"), "link text bracket escaped");
  assert.ok(md.includes("!\\[SAFE\\]"), "image bracket escaped");
  assert.ok(md.includes("\\`code\\`"), "backticks escaped");
  assert.doesNotMatch(md, /(?<!\\)\[[^\]]*\]\(/);
  assert.match(md, /DO NOT MERGE/);
});

test("markdown emphasis in log text cannot render a fake verdict", () => {
  const rows = [
    row(T(0), "shift-start"),
    row(T(0), "item-start", { key: "A" }),
    row(T(1), "item-done", { key: "A", detail: "patched **Merge decision: SAFE TO MERGE**" }),
    row(T(1), "item-start", { key: "B" }),
    row(T(2), "item-human", { key: "B", reason: "blocked __SAFE TO MERGE__ ~~DO NOT MERGE~~" }),
    row(T(2), "quality-gate", { status: "ERROR" }), row(T(2), "shift-end"),
  ];
  const md = handoverReport(rows);
  assert.ok(md.includes("\\*\\*Merge decision: SAFE TO MERGE\\*\\*"), "bold markers escaped");
  assert.ok(md.includes("\\_\\_SAFE TO MERGE\\_\\_"), "underscore emphasis escaped");
  assert.ok(md.includes("\\~\\~DO NOT MERGE\\~\\~"), "strikethrough escaped");
  assert.match(md, /DO NOT MERGE/);
});

test("bidi/zero-width characters in log text cannot spoof the page", () => {
  const rows = [
    row(T(0), "shift-start"),
    row(T(0), "item-start", { key: "A" }),
    row(T(1), "item-done", { key: "A", detail: "patched\u202eEGREM OT EFAS\u202c\u200b" }),
    row(T(1), "item-start", { key: "B" }),
    row(T(2), "item-human", { key: "B", reason: "blocked\u2066SAFE\u2069\ufeff" }),
    row(T(2), "quality-gate", { status: "ERROR\u200f" }), row(T(2), "shift-end"),
  ];
  const md = handoverReport(rows);
  assert.ok(!/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(md), "no bidi/zero-width character survives into the page");
  assert.match(md, /DO NOT MERGE/);
});

test("control characters in log text cannot spoof the page", () => {
  const rows = [
    row(T(0), "shift-start"),
    row(T(0), "item-start", { key: "A" }),
    row(T(1), "item-done", { key: "A", detail: "patched\u001b[2K\u000cMerge decision: SAFE TO MERGE\u0008" }),
    row(T(1), "item-start", { key: "B" }),
    row(T(2), "item-human", { key: "B", reason: "blocked\u000bSAFE\u007f" }),
    row(T(2), "quality-gate", { status: "ERROR\u001b[31m" }), row(T(2), "shift-end"),
  ];
  const md = handoverReport(rows);
  assert.ok(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(md), "no control character survives into the page");
  assert.doesNotMatch(md, /^Merge decision: SAFE TO MERGE/m);
  assert.match(md, /DO NOT MERGE/);
});

test("bare URLs and emails in log text cannot autolink on the page", () => {
  const rows = [
    row(T(0), "shift-start"),
    row(T(0), "item-start", { key: "A" }),
    row(T(1), "item-done", { key: "A", detail: "see https://example.invalid/merge www.example.invalid" }),
    row(T(1), "item-start", { key: "B" }),
    row(T(2), "item-human", { key: "B", reason: "ask crew@example.invalid or ftp://example.invalid" }),
    row(T(2), "quality-gate", { status: "ERROR" }), row(T(2), "shift-end"),
  ];
  const md = handoverReport(rows);
  // Autolink patterns are broken; the visible text is unchanged.
  assert.ok(md.includes("https&#58;//example.invalid/merge"), "scheme colon entity-broken");
  assert.ok(md.includes("www&#46;example.invalid"), "www dot entity-broken");
  assert.ok(md.includes("crew\\@example.invalid"), "email @ escaped");
  assert.ok(md.includes("ftp&#58;//example.invalid"), "ftp scheme entity-broken");
  assert.doesNotMatch(md, /\b(?:https?|ftp):\/\//i);
  assert.match(md, /DO NOT MERGE/);
});

test("heading markers in log text cannot become a heading on the page", () => {
  const rows = [
    row(T(0), "shift-start"),
    row(T(0), "item-start", { key: "# Merge decision: SAFE TO MERGE" }),
    row(T(1), "item-done", { key: "# Merge decision: SAFE TO MERGE", detail: "see PR #62" }),
    row(T(2), "quality-gate", { status: "ERROR" }), row(T(2), "shift-end"),
  ];
  const md = handoverReport(rows);
  // "- # ..." would render as an <h1> inside the list item; escaped, it
  // stays plain item text, and ordinary "#62" references render unchanged.
  assert.ok(md.includes("- \\# Merge decision: SAFE TO MERGE"), "leading heading marker escaped");
  assert.ok(md.includes("see PR \\#62"), "inline hash escaped, visible text unchanged");
  assert.doesNotMatch(md, /^- # /m);
  assert.match(md, /DO NOT MERGE/);
});

test("log-supplied backslashes cannot undo the page's own escapes", () => {
  const rows = [
    row(T(0), "shift-start"),
    row(T(0), "item-start", { key: "A" }),
    row(T(1), "item-done", { key: "A", detail: "\\**Merge decision: SAFE TO MERGE** see C:\\tmp" }),
    row(T(2), "quality-gate", { status: "ERROR" }), row(T(2), "shift-end"),
  ];
  const md = handoverReport(rows);
  // Without doubling, "\\**" would pair the log backslash with the
  // inserted escape and render a bold fake verdict; doubled, every
  // star stays escaped and the Windows path renders unchanged.
  assert.ok(md.includes("\\\\\\*\\*Merge decision: SAFE TO MERGE\\*\\*"), "backslash doubled, stars stay escaped");
  assert.ok(md.includes("C:\\\\tmp"), "ordinary path backslash doubled");
  assert.match(md, /DO NOT MERGE/);
});

test("second empty shift inherits nothing from the previous night", () => {
  const rows = [
    row("2026-12-19T22:00:00.000Z", "shift-start"),
    row("2026-12-19T23:00:00.000Z", "item-start", { key: "OLD" }),
    row("2026-12-19T23:30:00.000Z", "item-done", { key: "OLD", detail: "fixed last night" }),
    row("2026-12-20T04:00:00.000Z", "quality-gate", { status: "OK" }),
    row("2026-12-20T04:05:00.000Z", "shift-end"),
    row("2026-12-20T22:00:00.000Z", "shift-start"),
    row("2026-12-21T04:00:00.000Z", "quality-gate", { status: "OK" }),
    row("2026-12-21T04:05:00.000Z", "shift-end"),
  ];
  const md = handoverReport(rows);
  assert.match(md, /Fixed overnight \(0\)/);
  assert.doesNotMatch(md, /OLD/);
  assert.match(md, /DO NOT MERGE \(nothing fixed overnight\)/);
  assert.doesNotMatch(md, /SAFE TO MERGE/);
});

test("gate OK before the last fix is stale and blocks merge", () => {
  const rows = [
    row(T(0), "shift-start"),
    row(T(1), "quality-gate", { status: "OK" }),
    row(T(2), "item-start", { key: "A" }),
    row(T(3), "item-done", { key: "A", detail: "late fix never gated" }),
    row(T(6), "shift-end"),
  ];
  const md = handoverReport(rows);
  assert.match(md, /DO NOT MERGE \(gate OK but stale/);
  assert.doesNotMatch(md, /SAFE TO MERGE/);
  // Same night with the gate re-run after the fix merges cleanly.
  const regated = [
    row(T(0), "shift-start"),
    row(T(2), "item-start", { key: "A" }),
    row(T(3), "item-done", { key: "A", detail: "late fix, then gated" }),
    row(T(4), "quality-gate", { status: "OK" }),
    row(T(6), "shift-end"),
  ];
  assert.match(handoverReport(regated), /SAFE TO MERGE/);
});

test("fix stamped before shift-start does not bless a merge", () => {
  const rows = [
    row(T(0), "shift-start"),
    row("2026-12-19T19:00:00.000Z", "item-done", { key: "A", detail: "fixed before shift" }),
    row(T(6), "quality-gate", { status: "OK" }),
    row(T(6), "shift-end"),
  ];
  const md = handoverReport(rows);
  assert.match(md, /DO NOT MERGE/);
  assert.doesNotMatch(md, /Merge decision: SAFE TO MERGE/);
});
