import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModelProposer, parseProposal, buildPrompt, containsSecretLike } from "../src/proposer.mjs";
import { createPatchFixer } from "../src/fixer.mjs";

const ws = () => { const d = mkdtempSync(join(tmpdir(), "ns-")); writeFileSync(join(d, "a.js"), "var x = 1;\n"); return d; };
const ok = (content) => ({ ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) });
const item = { key: "K1", type: "CODE_SMELL", severity: "MINOR", message: "use const", component: "a.js", line: 1 };
const noSleep = async () => {};

test("happy path: proposal parsed, file pinned, fixer applies it", async () => {
  const d = ws(); let seen;
  const propose = createModelProposer({ workspace: d, baseUrl: "https://api.example/v1/", model: "m", apiKey: "sekret", sleep: noSleep,
    fetchFn: async (url, opts) => { seen = { url, opts }; return ok('{"file":"a.js","find":"var x","replace":"const x","summary":"var->const"}'); } });
  const fixer = createPatchFixer({ workspace: d, propose });
  const r = await fixer(item);
  assert.match(r, /patched a\.js/);
  assert.equal(seen.url, "https://api.example/v1/chat/completions");
  assert.equal(seen.opts.headers.authorization, "Bearer sekret");
  assert.ok(!seen.opts.body.includes("sekret"), "key must not enter prompt");
});

test("decline, garbage, and wrong-file replies route to human (throw, no retry)", async () => {
  const d = ws(); let calls = 0;
  const mk = (content) => createModelProposer({ workspace: d, baseUrl: "https://x/v1", model: "m", sleep: noSleep,
    fetchFn: async () => { calls++; return ok(content); } });
  await assert.rejects(mk('{"decline":"needs design call"}')(item), /model declined/);
  await assert.rejects(mk("sure! here is a fix...")(item), /not valid JSON/);
  await assert.rejects(mk('{"file":"b.js","find":"var x","replace":"const x"}')(item), /different file/);
  assert.equal(calls, 3);
});

test("429 retries with backoff then succeeds; 401 fails fast without leaking key", async () => {
  const d = ws(); let n = 0;
  const flaky = createModelProposer({ workspace: d, baseUrl: "https://x/v1", model: "m", apiKey: "sekret", sleep: noSleep,
    fetchFn: async () => (++n < 3 ? { ok: false, status: 429 } : ok('{"file":"a.js","find":"var x","replace":"const x"}')) });
  assert.equal((await flaky(item)).replace, "const x");
  const denied = createModelProposer({ workspace: d, baseUrl: "https://x/v1", model: "m", apiKey: "sekret", sleep: noSleep,
    fetchFn: async () => ({ ok: false, status: 401 }) });
  await assert.rejects(denied(item), (e) => /HTTP 401/.test(e.message) && !e.message.includes("sekret"));
});

test("sensitive file is never shown to the model", async () => {
  const d = ws(); writeFileSync(join(d, ".env"), "TOKEN=abc\n"); let called = false;
  const propose = createModelProposer({ workspace: d, baseUrl: "https://x/v1", model: "m", sleep: noSleep,
    fetchFn: async () => { called = true; return ok("{}"); } });
  await assert.rejects(propose({ ...item, component: ".env" }), /sensitive path/);
  assert.equal(called, false);
});

test("parseProposal tolerates one fence; buildPrompt carries issue + verbatim file", () => {
  assert.equal(parseProposal('```json\n{"file":"a.js","find":"x","replace":"y"}\n```').replace, "y");
  const p = buildPrompt(item, "var x = 1;\n");
  assert.match(p, /K1/); assert.match(p, /var x = 1;/); assert.match(p, /decline/);
});

test("binary file is never shown to the model (no fetch call)", async () => {
  const d = ws();
  writeFileSync(join(d, "blob.bin"), Buffer.from([1, 2, 0, 3]));
  let calls = 0;
  const propose = createModelProposer({ workspace: d, baseUrl: "https://api.example/v1", model: "m", sleep: noSleep,
    fetchFn: async () => { calls++; return ok("{}"); } });
  await assert.rejects(() => propose({ ...item, component: "blob.bin" }), /binary file/);
  assert.equal(calls, 0);
});

test("hardcoded secret in ordinary file is never sent to the model", async () => {
  const d = ws();
  writeFileSync(join(d, "cfg.js"), 'const api_key = "abcd1234efgh5678";\nvar x = 1;\n');
  let calls = 0;
  const propose = createModelProposer({ workspace: d, baseUrl: "https://x/v1", model: "m", sleep: noSleep,
    fetchFn: async () => { calls++; return ok("{}"); } });
  await assert.rejects(() => propose({ ...item, component: "cfg.js" }), /hardcoded secret/);
  assert.equal(calls, 0);
});

test("containsSecretLike: token shapes hit, ordinary code mentioning password passes", () => {
  assert.equal(containsSecretLike("-----BEGIN PRIVATE KEY-----"), true);
  assert.equal(containsSecretLike("const k = 'AKIAIOSFODNN7EXAMPLE';"), true);
  assert.equal(containsSecretLike("function checkPassword(password) { return password.length > 8; }"), false);
  assert.equal(containsSecretLike("const password = process.env.DB_PASSWORD;"), false);
});
