// Parse SonarQube Cloud /api/issues/search payloads into triage input.
// Unknown/missing fields stay undefined so triage routes them to a human.
export function parseSonarIssues(payload) {
  const issues = Array.isArray(payload?.issues) ? payload.issues : [];
  return issues.map(raw => {
    // A null/non-object row must not crash the parse: it becomes a
    // keyless issue triage routes to a human.
    const i = raw && typeof raw === "object" ? raw : {};
    return {
    key: i.key ?? null, type: i.type, severity: i.severity,
    effort: i.effort, status: i.status,
    // Sonar component is "<projectKey>:<path>"; the patcher needs the path.
    component: typeof i.component === "string" && i.component.includes(":")
      ? i.component.slice(i.component.indexOf(":") + 1) : (i.component ?? null),
    line: i.line ?? null,
    message: i.message ?? "",
    };
  });
}
export function parseQualityGate(payload) {
  const s = payload?.projectStatus?.status;
  // Trim at the source too: a padded/blank status must not reach the
  // cli/runner merge decision or the evidence log verbatim.
  return typeof s === "string" && s.trim() ? s.trim() : "UNKNOWN";
}
