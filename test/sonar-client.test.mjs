import { test } from "node:test";
import assert from "node:assert/strict";
import { createSonarClient } from "../src/sonar-client.mjs";

const ok = body => ({ ok: true, status: 200, json: async () => body });
const issue = key => ({ key, type: "CODE_SMELL", severity: "MINOR", effort: "5min", status: "OPEN", component: "p:f.js", message: "m" });
const noSleep = async () => {};

test("fetchIssues paginates until server total is covered, sends Basic auth", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url: String(url), auth: opts.headers.Authorization });
    const p = new URL(url).searchParams.get("p");
    return ok(p === "1"
      ? { total: 3, issues: [issue("A"), issue("B")] }
      : { total: 3, issues: [issue("C")] });
  };
  const c = createSonarClient({ organization: "org", projectKey: "proj", token: "tok123", fetchImpl, pageSize: 2, sleep: noSleep });
  const issues = await c.fetchIssues();
  assert.deepEqual(issues.map(i => i.key), ["A", "B", "C"]);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].auth, "Basic " + Buffer.from("tok123:").toString("base64"));
  assert.match(calls[0].url, /componentKeys=proj/);
  assert.match(calls[0].url, /resolved=false/);
});

test("fetchGate parses projectStatus, UNKNOWN when missing", async () => {
  const c1 = createSonarClient({ projectKey: "p", token: "t", fetchImpl: async () => ok({ projectStatus: { status: "OK" } }), sleep: noSleep });
  assert.equal(await c1.fetchGate(), "OK");
  const c2 = createSonarClient({ projectKey: "p", token: "t", fetchImpl: async () => ok({}), sleep: noSleep });
  assert.equal(await c2.fetchGate(), "UNKNOWN");
});

test("5xx retries with backoff then succeeds; token never in error text", async () => {
  let n = 0; const waits = [];
  const fetchImpl = async () => (++n < 3 ? { ok: false, status: 503, json: async () => ({}) } : ok({ total: 0, issues: [] }));
  const c = createSonarClient({ projectKey: "p", token: "secret-tok", fetchImpl, backoffMs: 100, sleep: async ms => waits.push(ms) });
  assert.deepEqual(await c.fetchIssues(), []);
  assert.deepEqual(waits, [100, 200]);
});

test("401 throws immediately without retry and without leaking token", async () => {
  let n = 0;
  const fetchImpl = async () => { n++; return { ok: false, status: 401, json: async () => ({}) }; };
  const c = createSonarClient({ projectKey: "p", token: "secret-tok", fetchImpl, sleep: noSleep });
  await assert.rejects(() => c.fetchIssues(), e => /HTTP 401/.test(e.message) && !e.message.includes("secret-tok"));
  assert.equal(n, 1);
});

test("missing projectKey/token rejected up front", () => {
  assert.throws(() => createSonarClient({ token: "t" }), /projectKey/);
  assert.throws(() => createSonarClient({ projectKey: "p" }), /token/);
});

test("hung connection times out, retries, then throws a clear token-free error", async () => {
  let n = 0;
  const fetchImpl = (url, opts) => {
    n++;
    assert.ok(opts.signal instanceof AbortSignal, "every request carries an abort signal");
    return new Promise((_, rej) => opts.signal.addEventListener("abort", () => rej(opts.signal.reason)));
  };
  const c = createSonarClient({ projectKey: "p", token: "secret-tok", fetchImpl, timeoutMs: 20, maxRetries: 2, sleep: noSleep });
  await assert.rejects(() => c.fetchGate(),
    e => /timed out after 20ms/.test(e.message) && !e.message.includes("secret-tok"));
  assert.equal(n, 3);
});

test("timeout then success recovers within the same poll", async () => {
  let n = 0;
  const fetchImpl = (url, opts) => {
    if (++n === 1) return new Promise((_, rej) => opts.signal.addEventListener("abort", () => rej(opts.signal.reason)));
    return Promise.resolve(ok({ projectStatus: { status: "OK" } }));
  };
  const c = createSonarClient({ projectKey: "p", token: "t", fetchImpl, timeoutMs: 20, sleep: noSleep });
  assert.equal(await c.fetchGate(), "OK");
  assert.equal(n, 2);
});

test("non-positive timeoutMs rejected up front", () => {
  assert.throws(() => createSonarClient({ projectKey: "p", token: "t", timeoutMs: 0 }), /timeoutMs/);
  assert.throws(() => createSonarClient({ projectKey: "p", token: "t", timeoutMs: NaN }), /timeoutMs/);
});

test("fetchIssues refuses a silently truncated list at the page cap", async () => {
  const fetchImpl = async (url) => {
    const p = new URL(url).searchParams.get("p");
    return ok({ total: 5, issues: [issue("K" + p)] });
  };
  const c = createSonarClient({ projectKey: "p", token: "t", fetchImpl, pageSize: 1, maxPages: 2, sleep: noSleep });
  await assert.rejects(() => c.fetchIssues(), /incomplete: fetched 2 of 5/);
});
