// Entry point: wires config -> Sonar client -> supervisor -> evidence +
// handover. Config comes from env only; the token is never printed, never
// put in an error, and never written to the shift log. Guardrails encode
// the judging rules: poll interval must stay within the evidence
// heartbeat-coverage limit (30min), and a shift shorter than 6h runs but
// is flagged up front as not qualifying as unattended evidence, so a demo
// run can never be mistaken for the real thing.
import { writeFileSync } from "node:fs";
import { createSonarClient } from "./sonar-client.mjs";
import { createModelProposer } from "./proposer.mjs";
import { createPatchFixer } from "./fixer.mjs";
import { createVerifiedFixer, parseCheckCommand } from "./verify.mjs";
import { superviseShift } from "./supervisor.mjs";
import { readShiftLog } from "./shiftlog.mjs";
import { verifyEvidence } from "./evidence.mjs";
import { handoverReport } from "./handover.mjs";
import { runPreflight, preflightReport } from "./preflight.mjs";
import { acquireLock } from "./lock.mjs";
import { createOmegaGovernedFixer } from "./omega.mjs";

const num = (v, name) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number, got: ${v}`);
  return n;
};

export function loadConfig(env = process.env) {
  const dryRun = env.NIGHT_SHIFT_DRY_RUN === "1";
  const missing = [];
  if (!dryRun) {
    if (!env.SONAR_TOKEN) missing.push("SONAR_TOKEN");
    if (!env.SONAR_PROJECT_KEY) missing.push("SONAR_PROJECT_KEY");
  }
  if (missing.length) {
    throw new Error(`missing required env: ${missing.join(", ")} (or set NIGHT_SHIFT_DRY_RUN=1)`);
  }
  const durationHours = env.NIGHT_SHIFT_HOURS ? num(env.NIGHT_SHIFT_HOURS, "NIGHT_SHIFT_HOURS") : 6;
  const pollMinutes = env.NIGHT_SHIFT_POLL_MINUTES ? num(env.NIGHT_SHIFT_POLL_MINUTES, "NIGHT_SHIFT_POLL_MINUTES") : 15;
  if (pollMinutes > 30) {
    throw new Error(`NIGHT_SHIFT_POLL_MINUTES=${pollMinutes} exceeds the 30min evidence heartbeat-coverage limit`);
  }
  // Model layer is all-or-nothing: a half-configured model would silently
  // route every fix to the human list, so partial env is a hard error.
  // MODEL_API_KEY is optional (local Ollama needs none).
  const modelParts = { MODEL_BASE_URL: env.MODEL_BASE_URL, MODEL_NAME: env.MODEL_NAME };
  const modelSet = Object.entries(modelParts).filter(([, v]) => v).map(([k]) => k);
  if (modelSet.length === 1) {
    const missingModel = Object.keys(modelParts).find((k) => !modelParts[k]);
    throw new Error(`partial model config: ${modelSet[0]} set but ${missingModel} missing (set both, or neither for triage-only)`);
  }
  const model = modelSet.length === 2
    ? { baseUrl: env.MODEL_BASE_URL, name: env.MODEL_NAME, apiKey: env.MODEL_API_KEY || undefined }
    : null;
  const warnings = [];
  if (durationHours < 6) warnings.push(`shift is ${durationHours}h (<6h): log will NOT qualify as unattended evidence`);
  if (dryRun) warnings.push("dry-run: no Sonar connection, issues list is empty, nothing is fixed");
  if (!dryRun && !model) warnings.push("no model configured (MODEL_BASE_URL/MODEL_NAME unset): triage-only, every fix routes to the human list");
  const checkCommand = parseCheckCommand(env.NIGHT_SHIFT_CHECK_CMD);
  if (model && !checkCommand) warnings.push("no NIGHT_SHIFT_CHECK_CMD: patches apply without post-fix verification");
  return {
    dryRun,
    token: env.SONAR_TOKEN ?? null,
    projectKey: env.SONAR_PROJECT_KEY ?? null,
    organization: env.SONAR_ORGANIZATION || undefined,
    baseUrl: env.SONAR_BASE_URL || "https://sonarcloud.io",
    logPath: env.NIGHT_SHIFT_LOG || "night-shift-log.jsonl",
    handoverPath: env.NIGHT_SHIFT_HANDOVER || "night-shift-handover.md",
    durationMs: durationHours * 3600000,
      pollMs: pollMinutes * 60000,
    model,
    checkCommand,
    workspace: env.NIGHT_SHIFT_WORKSPACE || process.cwd(),
    omega: env.NIGHT_SHIFT_OMEGA === "1",
    omegaRootDir: env.NIGHT_SHIFT_OMEGA_ROOT || ".omega/night-shift",
    warnings,
  };
}

function wrapVerified(config, fixer) {
  const governed = config.omega
    ? createOmegaGovernedFixer({ workspace: config.workspace, fixer, rootDir: config.omegaRootDir })
    : fixer;
  return config.checkCommand
    ? createVerifiedFixer({ workspace: config.workspace, fixer: governed, command: config.checkCommand })
    : governed;
}

export async function runNightShift(config, {
  clientFactory = createSonarClient,
  supervise = superviseShift,
  fixer = config.model
    ? wrapVerified(config, createPatchFixer({
        workspace: config.workspace,
        propose: createModelProposer({
          workspace: config.workspace,
          baseUrl: config.model.baseUrl,
          apiKey: config.model.apiKey,
          model: config.model.name,
        }),
      }))
    : undefined,
  now,
  sleep,
  signal,
} = {}) {
  const client = config.dryRun
    ? { fetchIssues: async () => [], fetchGate: async () => "UNKNOWN" }
    : clientFactory({
        baseUrl: config.baseUrl,
        organization: config.organization,
        projectKey: config.projectKey,
        token: config.token,
      });
  // One shift per evidence log: a second concurrent run would interleave
  // heartbeats and corrupt the >=6h span. Stale locks (killed run) are
  // stolen inside acquireLock, so pull-the-plug recovery still works.
  const lock = acquireLock(config.logPath);
  let result;
  try {
    result = await supervise({
      logPath: config.logPath,
      fetchIssues: client.fetchIssues,
      fetchGate: client.fetchGate,
      fixer,
      durationMs: config.durationMs,
    pollMs: config.pollMs,
      ...(now ? { now } : {}),
      ...(sleep ? { sleep } : {}),
      ...(signal ? { signal } : {}),
    });
  } finally {
    lock.release();
  }
  const rows = readShiftLog(config.logPath);
  const evidence = verifyEvidence(rows);
  const handover = handoverReport(rows);
  writeFileSync(config.handoverPath, handover);
  return { ...result, evidence, handover, warnings: config.warnings };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = loadConfig();
  if (process.argv.includes("--preflight")) {
    const result = await runPreflight(config, { clientFactory: createSonarClient });
    process.stdout.write(preflightReport(result));
    process.exit(result.ok ? 0 : 1);
  }
  for (const w of config.warnings) console.error(`warning: ${w}`);
  // First SIGINT/SIGTERM stops gracefully between polls (log + handover
  // still written); a second signal is the operator's hard kill.
  const controller = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.once(sig, () => {
      console.error(`\n${sig}: stopping after current poll (signal again to hard-kill)`);
      controller.abort();
    });
  }
  const r = await runNightShift(config, { signal: controller.signal });
  console.log(`polls=${r.polls} fixed=${r.fixed} routed=${r.routed} pollFailures=${r.pollFailures} gate=${r.gate}`);
  console.log(`evidence: ${r.evidence.ok ? "QUALIFIES" : "DOES NOT QUALIFY YET"}; handover written to ${config.handoverPath}`);
  // Explicit exit: after a signal-stop the interrupted poll timer is still
  // pending and would otherwise hold the process open for a full interval.
  process.exit(0);
}
