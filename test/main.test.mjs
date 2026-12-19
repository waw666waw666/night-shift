import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, runNightShift } from "../src/main.mjs";

test("missing env lists every missing var at once, token never echoed", () => {
  assert.throws(() => loadConfig({}), /SONAR_TOKEN, SONAR_PROJECT_KEY/);
  assert.throws(() => loadConfig({ SONAR_TOKEN: "secret-xyz" }), e =>
    /SONAR_PROJECT_KEY/.test(e.message) && !e.message.includes("secret-xyz"));
});

test("poll interval above evidence coverage limit is refused", () => {
  assert.throws(
    () => loadConfig({ NIGHT_SHIFT_DRY_RUN: "1", NIGHT_SHIFT_POLL_MINUTES: "45" }),
    /30min evidence heartbeat-coverage limit/);
});

test("short shift runs but is flagged as not qualifying", () => {
  const c = loadConfig({ NIGHT_SHIFT_DRY_RUN: "1", NIGHT_SHIFT_HOURS: "0.5" });
  assert.equal(c.durationMs, 1800000);
  assert.ok(c.warnings.some(w => w.includes("NOT qualify")));
  assert.ok(c.warnings.some(w => w.includes("dry-run")));
});

test("defaults are a qualifying 6h shift polling every 15min", () => {
  const c = loadConfig({ SONAR_TOKEN: "t", SONAR_PROJECT_KEY: "p" });
  assert.equal(c.durationMs, 6 * 3600000);
  assert.equal(c.pollMs, 15 * 60000);
  assert.equal(c.warnings.length, 1);
  assert.ok(c.warnings[0].includes("triage-only"));
});

test("dry-run end to end: fake clock 6h shift qualifies and writes handover", async () => {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-"));
  const config = loadConfig({
    NIGHT_SHIFT_DRY_RUN: "1",
    NIGHT_SHIFT_LOG: join(dir, "log.jsonl"),
    NIGHT_SHIFT_HANDOVER: join(dir, "handover.md"),
  });
  let t = Date.parse("2026-12-18T23:00:00Z");
  const r = await runNightShift(config, {
    now: () => new Date(t),
    sleep: async ms => { t += ms; },
  });
  assert.equal(r.pollFailures, 0);
  // Dry-run gate is UNKNOWN, so evidence must NOT claim qualification.
  assert.equal(r.evidence.ok, false);
  assert.equal(r.evidence.checks.span, true);
  assert.equal(r.evidence.checks.gateRecorded, false);
  const handover = readFileSync(config.handoverPath, "utf8");
  assert.match(handover, /Night Shift handover/);
  assert.match(handover, /DOES NOT QUALIFY YET/);
});

test("live wiring passes env config to the client factory, token not in log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "night-shift-"));
  const config = loadConfig({
    SONAR_TOKEN: "secret-xyz",
    SONAR_PROJECT_KEY: "proj",
    SONAR_ORGANIZATION: "org",
    NIGHT_SHIFT_HOURS: "0.25",
    NIGHT_SHIFT_LOG: join(dir, "log.jsonl"),
    NIGHT_SHIFT_HANDOVER: join(dir, "handover.md"),
  });
  let seen;
  let t = Date.parse("2026-12-18T23:00:00Z");
  const r = await runNightShift(config, {
    clientFactory: opts => {
      seen = opts;
      return { fetchIssues: async () => [], fetchGate: async () => "OK" };
    },
    now: () => new Date(t),
    sleep: async ms => { t += ms; },
  });
  assert.equal(seen.projectKey, "proj");
  assert.equal(seen.organization, "org");
  assert.equal(r.gate, "OK");
  assert.ok(!readFileSync(config.logPath, "utf8").includes("secret-xyz"));
  assert.ok(!r.handover.includes("secret-xyz"));
});

test("partial model config is a hard error naming the missing var", () => {
  assert.throws(
    () => loadConfig({ NIGHT_SHIFT_DRY_RUN: "1", MODEL_BASE_URL: "http://localhost:11434/v1" }),
    /MODEL_NAME missing/);
  assert.throws(
    () => loadConfig({ NIGHT_SHIFT_DRY_RUN: "1", MODEL_NAME: "some-model" }),
    /MODEL_BASE_URL missing/);
});

test("full model config loads, key optional, key never in warnings", () => {
  const c = loadConfig({ NIGHT_SHIFT_DRY_RUN: "1", MODEL_BASE_URL: "http://x/v1", MODEL_NAME: "m" });
  assert.equal(c.model.name, "m");
  assert.equal(c.model.apiKey, undefined);
  const c2 = loadConfig({ SONAR_TOKEN: "t", SONAR_PROJECT_KEY: "p", MODEL_BASE_URL: "http://x/v1", MODEL_NAME: "m", MODEL_API_KEY: "sk-secret-xyz" });
  assert.ok(!c2.warnings.join(" ").includes("sk-secret-xyz"));
  assert.ok(!c2.warnings.some(w => w.includes("triage-only")));
});

test("live run without model warns triage-only instead of silently fixing nothing", () => {
  const c = loadConfig({ SONAR_TOKEN: "t", SONAR_PROJECT_KEY: "p" });
  assert.equal(c.model, null);
  assert.ok(c.warnings.some(w => w.includes("triage-only")));
});

test("runNightShift builds a real fixer from model config end to end", async () => {
  const { createServer } = await import("node:http");
  const { writeFileSync: wf } = await import("node:fs");
  const dir = mkdtempSync(join(tmpdir(), "ns-wire-"));
  wf(join(dir, "a.js"), "const x = 1;\n");
  const server = createServer((req, res) => {
    let body = ""; req.on("data", c => body += c); req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(
        { file: "a.js", find: "const x = 1;", replace: "const x = 2;", summary: "bump x" }) } }] }));
    });
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  try {
    const config = loadConfig({
      SONAR_TOKEN: "t", SONAR_PROJECT_KEY: "p",
      MODEL_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`, MODEL_NAME: "m",
      NIGHT_SHIFT_WORKSPACE: dir,
      NIGHT_SHIFT_LOG: join(dir, "log.jsonl"),
      NIGHT_SHIFT_HANDOVER: join(dir, "handover.md"),
      NIGHT_SHIFT_HOURS: "0.001", NIGHT_SHIFT_POLL_MINUTES: "1",
    });
    let detail = null;
    const supervise = async ({ fixer }) => {
      detail = await fixer({ key: "K1", component: "a.js", message: "fix x" });
      return { polls: 1, fixed: 1, routed: 0, pollFailures: 0, gate: "UNKNOWN" };
    };
    await runNightShift(config, {
      clientFactory: () => ({ fetchIssues: async () => [], fetchGate: async () => "UNKNOWN" }),
      supervise,
    });
    assert.match(detail, /patched a\.js/);
    assert.equal(readFileSync(join(dir, "a.js"), "utf8"), "const x = 2;\n");
  } finally { server.close(); }
});
