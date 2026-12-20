// Preflight: fail in minute one, not hour five. A >=6h unattended evidence
// run is the scarcest resource in this hackathon (one shot per night, and
// the log only counts if heartbeats cover the whole window), so before
// starting a shift we probe everything the shift will depend on: the log
// directory is writable, the workspace exists, the model endpoint answers
// and actually serves the configured model name, and SonarQube returns a
// gate status. Every probe is read-only, time-boxed, and never prints a
// token or key. A failed probe is a hard stop with the reason named; a
// triage-only / dry-run config downgrades the missing piece to a warning
// instead of pretending the run will fix anything.
import { accessSync, constants, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

const withTimeout = async (fn, timeoutMs, label) => {
  let timer;
  try {
    return await Promise.race([
      fn(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs); }),
    ]);
  } finally { clearTimeout(timer); }
};

// OpenAI-compatible model probe: GET {baseUrl}/models, confirm the
// configured model is in the served list when the endpoint returns one.
// Some local servers (Ollama) answer /models without auth; the key, when
// set, travels only in the Authorization header.
const trimTrailingSlashes = (s) => { let out = String(s); while (out.endsWith("/")) out = out.slice(0, -1); return out; };

export async function probeModel({ baseUrl, name, apiKey, fetchImpl = fetch, timeoutMs = 10000 }) {
  const url = `${trimTrailingSlashes(baseUrl)}/models`;
  const res = await withTimeout(() => fetchImpl(url, {
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
  }), timeoutMs, "model probe");
  if (!res.ok) throw new Error(`model endpoint ${url} answered HTTP ${res.status}`);
  let served = null;
  try {
    const body = await res.json();
    if (Array.isArray(body?.data)) served = body.data.map(m => m?.id).filter(Boolean);
  } catch { /* non-JSON 200 still proves reachability */ }
  if (served && served.length && !served.includes(name)) {
    throw new Error(`model "${name}" not served by endpoint (serves: ${served.slice(0, 8).join(", ")}${served.length > 8 ? ", …" : ""})`);
  }
  return served ? `endpoint up, model "${name}" ${served.includes(name) ? "served" : "not listed (empty list)"}` : "endpoint up (no model list returned)";
}

export async function runPreflight(config, {
  clientFactory,
  fetchImpl = fetch,
  timeoutMs = 10000,
  fsProbe = (p) => accessSync(p, constants.W_OK),
  statImpl = statSync,
} = {}) {
  const checks = [];
  const add = (name, ok, detail, warnOnly = false) => checks.push({ name, ok, detail, warnOnly });

  // Log + handover directories must be writable before the shift starts;
  // discovering that at shift-end loses the whole evidence window.
  for (const [label, path] of [["log", config.logPath], ["handover", config.handoverPath]]) {
    const dir = dirname(resolve(path));
    try { fsProbe(dir); add(`${label} directory writable`, true, dir); }
    catch (e) { add(`${label} directory writable`, false, `${dir}: ${e.code ?? e.message}`); }
  }

  try {
    const st = statImpl(config.workspace);
    add("workspace exists", st.isDirectory(), config.workspace);
  } catch (e) { add("workspace exists", false, `${config.workspace}: ${e.code ?? e.message}`); }

  if (config.model) {
    try { add("model endpoint", true, await probeModel({ ...config.model, fetchImpl, timeoutMs })); }
    catch (e) { add("model endpoint", false, e.message); }
    add("post-patch check command", Boolean(config.checkCommand),
      config.checkCommand ? config.checkCommand.join(" ") : "unset: patches apply unverified", !config.checkCommand);
  } else {
    add("model endpoint", false, "no model configured: triage-only, every fix routes to the human list", true);
  }

  if (config.dryRun) {
    add("sonarqube gate", false, "dry-run: no Sonar connection, gate stays UNKNOWN", true);
  } else if (clientFactory) {
    try {
      const client = clientFactory({
        baseUrl: config.baseUrl, organization: config.organization,
        projectKey: config.projectKey, token: config.token,
      });
      // SonarQube Cloud gate endpoint measured 12s from this VM
      // (2026-12-20) — the generic 10s probe box killed a healthy
      // connection. The client's own per-request timeout is 30s;
      // never wrap it tighter than that.
      const gate = await withTimeout(() => client.fetchGate(), Math.max(timeoutMs, 30000), "sonar probe");
      add("sonarqube gate", gate !== "UNKNOWN", `gate=${gate}`);
    } catch (e) { add("sonarqube gate", false, e.message); }
  }

  for (const w of config.warnings ?? []) add("config warning", false, w, true);

  const ok = checks.every(c => c.ok || c.warnOnly);
  return { ok, checks };
}

export function preflightReport(result) {
  const lines = ["# Night Shift preflight"];
  for (const c of result.checks) {
    lines.push(`- [${c.ok ? "PASS" : c.warnOnly ? "WARN" : "FAIL"}] ${c.name}: ${c.detail}`);
  }
  lines.push(`Verdict: ${result.ok ? "READY TO START THE SHIFT" : "DO NOT START — fix the FAIL lines first"}`);
  return lines.join("\n") + "\n";
}
