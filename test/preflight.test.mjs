import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeModel, runPreflight, preflightReport } from "../src/preflight.mjs";

const dir = mkdtempSync(join(tmpdir(), "ns-preflight-"));
const baseConfig = {
  dryRun: false, token: "secret-token", projectKey: "p", organization: undefined,
  baseUrl: "https://sonarcloud.io", logPath: join(dir, "log.jsonl"),
  handoverPath: join(dir, "handover.md"), workspace: dir,
  model: { baseUrl: "http://localhost:11434/v1", name: "qwen", apiKey: "secret-key" },
  checkCommand: ["npm", "test"], warnings: [],
};
const okFetch = async (url, opts) => {
  assert.equal(url, "http://localhost:11434/v1/models");
  assert.equal(opts.headers.authorization, "Bearer secret-key");
  return { ok: true, status: 200, json: async () => ({ data: [{ id: "qwen" }, { id: "llama" }] }) };
};
const okClient = () => ({ fetchGate: async () => "OK", fetchIssues: async () => [] });

test("all probes pass: ready, and no secret leaks into the report", async () => {
  const r = await runPreflight(baseConfig, { clientFactory: okClient, fetchImpl: okFetch });
  assert.equal(r.ok, true);
  const report = preflightReport(r);
  assert.match(report, /READY TO START/);
  assert.ok(!report.includes("secret-token") && !report.includes("secret-key"));
});

test("model name not served by the endpoint is a hard fail naming what is served", async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: "llama" }] }) });
  const r = await runPreflight(baseConfig, { clientFactory: okClient, fetchImpl });
  assert.equal(r.ok, false);
  assert.match(preflightReport(r), /\[FAIL\] model endpoint: model "qwen" not served.*llama/);
});

test("unwritable log directory fails before the shift, not after it", async () => {
  const r = await runPreflight(
    { ...baseConfig, logPath: "/nonexistent-dir-xyz/log.jsonl" },
    { clientFactory: okClient, fetchImpl: okFetch });
  assert.equal(r.ok, false);
  assert.match(preflightReport(r), /\[FAIL\] log directory writable/);
});

test("sonar gate UNKNOWN or unreachable is a hard fail; dry-run only warns", async () => {
  const bad = await runPreflight(baseConfig, {
    clientFactory: () => ({ fetchGate: async () => { throw new Error("HTTP 401"); } }),
    fetchImpl: okFetch,
  });
  assert.equal(bad.ok, false);
  assert.match(preflightReport(bad), /\[FAIL\] sonarqube gate: HTTP 401/);
  const dry = await runPreflight({ ...baseConfig, dryRun: true }, { fetchImpl: okFetch });
  assert.equal(dry.ok, true);
  assert.match(preflightReport(dry), /\[WARN\] sonarqube gate: dry-run/);
});

test("slow sonar gate (past the generic probe box) still passes preflight", async () => {
  // Real gate endpoint measured 12s vs the 10s generic box (2026-12-20).
  const slowClient = () => ({
    fetchGate: async () => { await new Promise(r => setTimeout(r, 60)); return "NONE"; },
    fetchIssues: async () => [],
  });
  const r = await runPreflight(baseConfig, { clientFactory: slowClient, fetchImpl: okFetch, timeoutMs: 10 });
  assert.equal(r.ok, true);
  assert.match(preflightReport(r), /\[PASS\] sonarqube gate: gate=NONE/);
});

test("no model and no check command warn but do not block a triage-only run", async () => {
  const r = await runPreflight(
    { ...baseConfig, model: null, checkCommand: null, warnings: ["shift is 2h (<6h)"] },
    { clientFactory: okClient, fetchImpl: okFetch });
  assert.equal(r.ok, true);
  const report = preflightReport(r);
  assert.match(report, /\[WARN\] model endpoint: no model configured/);
  assert.match(report, /\[WARN\] config warning: shift is 2h/);
});

test("probeModel times out instead of hanging the preflight", async () => {
  const fetchImpl = () => new Promise(() => {});
  await assert.rejects(
    probeModel({ baseUrl: "http://x/v1", name: "m", fetchImpl, timeoutMs: 30 }),
    /timed out after 30ms/);
});
