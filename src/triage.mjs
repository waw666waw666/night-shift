// Night crew triage: decide what an unattended agent may touch overnight.
// Rule: nothing merges unless the SonarQube quality gate passes; security
// issues and anything needing design judgement wait for a human in the morning.
const SEVERITY_RANK = { BLOCKER: 5, CRITICAL: 4, MAJOR: 3, MINOR: 2, INFO: 1 };
const SAFE_TYPES = new Set(["CODE_SMELL", "BUG"]);
// Sonar effort strings: "2min", "1h", "1h30min", "1d". Anything up to
// 30 minutes is small enough unattended; unparseable effort waits.
function effortMinutes(effort) {
  const m = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)min)?$/.exec(String(effort || ""));
  if (!m || (!m[1] && !m[2] && !m[3])) return null;
  return Number(m[1] || 0) * 8 * 60 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
}

export function triageIssue(issue) {
  const reasons = [];
  if (!issue || typeof issue !== "object") return { action: "human", reasons: ["malformed issue"] };
  if (issue.type === "VULNERABILITY" || issue.type === "SECURITY_HOTSPOT") {
    return { action: "human", reasons: ["security issue: human review required"] };
  }
  // A keyless issue can never be settled/tracked in the evidence log
  // (every keyless row would collapse onto key=null and all but the
  // first would silently vanish), so it always waits for a human.
  // Blank counts as keyless: replay() rejects whitespace-only keys, so
  // a "   " key auto-fixed here would never settle in the log and
  // would be redone after every restart.
  if (typeof issue.key !== "string" || !issue.key.trim()) reasons.push("missing issue key: cannot track unattended");
  if (!SAFE_TYPES.has(issue.type)) reasons.push(`type ${issue.type} not in safe set`);
  const mins = effortMinutes(issue.effort);
  if (mins === null || mins > 30) reasons.push(`effort ${issue.effort} too large for unattended fix`);
  if ((SEVERITY_RANK[issue.severity] || 0) >= 4) reasons.push(`severity ${issue.severity} needs human sign-off`);
  if (issue.status && issue.status !== "OPEN") reasons.push(`status ${issue.status} not OPEN`);
  return reasons.length ? { action: "human", reasons } : { action: "auto-fix", reasons: ["safe type, small effort, below CRITICAL"] };
}

export function planNight(issues) {
  // A non-array payload (Sonar error object, undefined from a failed
  // parse) must fail loudly, never plan a silent empty night: the
  // supervisor records it as a poll failure and retries, and the
  // one-shot runner validates before opening the evidence log.
  if (!Array.isArray(issues)) {
    throw new TypeError(`planNight needs an array of issues, got: ${issues === null ? "null" : typeof issues}`);
  }
  const autoFix = [], human = [], seen = new Set();
  let duplicates = 0;
  for (const issue of issues) {
    const t = triageIssue(issue);
    // Keyless issues get a stable synthetic key from their identifying
    // fields so distinct malformed rows each reach the human list (and
    // the log) instead of collapsing onto one key=null row, while the
    // same malformed row re-polled still settles exactly once.
    // Trim a padded key (" ABC ") to the identity replay() and the
    // settled set will see, so the same issue padded differently in
    // overlapping polls still plans/settles exactly once.
    const key = (typeof issue?.key === "string" && issue.key.trim())
      ? issue.key.trim()
      : `malformed:${issue?.type ?? "?"}|${issue?.component ?? "?"}|${issue?.line ?? "?"}|${issue?.message ?? ""}`;
    // Paginated Sonar fetches can overlap and return the same issue
    // twice in one poll; the supervisor's settled set would catch it,
    // but the one-shot runner would fix/log it twice. First wins.
    if (seen.has(key)) { duplicates++; continue; }
    seen.add(key);
    // Carry the full issue through: the fixer/proposer need component,
    // message, type, severity and line — dropping them here silently
    // routed every real fix to the human list.
    (t.action === "auto-fix" ? autoFix : human).push({ ...(issue ?? {}), key, ...t });
  }
  return { autoFix, human, total: issues.length, duplicates };
}

// Merge decision: quality gate is the only authority. A green gate with
// unresolved human items still merges the auto-fix branch only.
export function mergeDecision({ qualityGate, plan }) {
  if (qualityGate !== "OK") return { merge: false, reason: `quality gate ${qualityGate}: hold all merges` };
  if (!plan || plan.autoFix.length === 0) return { merge: false, reason: "no auto-fix work to merge" };
  return { merge: true, reason: `gate OK; merge ${plan.autoFix.length} auto-fix(es), ${plan.human.length} item(s) wait for morning` };
}

export function morningReport({ startedAt, endedAt, plan, decision, qualityGate }) {
  const lines = [
    `# Night shift handover`, ``,
    `- Window: ${startedAt} -> ${endedAt}`,
    `- Issues seen: ${plan.total}; auto-fixed: ${plan.autoFix.length}; waiting for human: ${plan.human.length}`,
    `- Quality gate: ${qualityGate}`,
    `- Merge: ${decision.merge ? "YES" : "NO"} — ${decision.reason}`, ``,
    `## Waiting for human`,
    ...plan.human.map(h => `- ${h.key}: ${h.reasons.join("; ")}`),
  ];
  return lines.join("\n") + "\n";
}
