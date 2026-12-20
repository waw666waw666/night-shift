// Live SonarQube Cloud client: the real fetchIssues/fetchGate the supervisor
// polls with. Token comes from the caller (env in production), is sent as
// HTTP Basic auth (token as username, empty password — Sonar's documented
// scheme), and is never written into errors or logs. Pagination walks
// /api/issues/search until the server-reported total is covered; a page
// cap stops a runaway loop. Transient failures (429/5xx/network) retry
// with exponential backoff; auth/4xx failures throw immediately so the
// supervisor heartbeats a real configuration problem instead of spinning.
// Every request carries an abort timeout: a hung connection must surface
// as a retryable poll failure, never stall the shift past the evidence
// heartbeat-coverage limit.
import { parseSonarIssues, parseQualityGate } from "./sonar.mjs";

const sleepReal = ms => new Promise(r => setTimeout(r, ms));

const trimTrailingSlashes = (s) => { let out = String(s); while (out.endsWith("/")) out = out.slice(0, -1); return out; };

export function createSonarClient({
  baseUrl = "https://sonarcloud.io",
  organization,
  projectKey,
  token,
  fetchImpl = fetch,
  pageSize = 100,
  maxPages = 20,
  maxRetries = 3,
  backoffMs = 1000,
  timeoutMs = 30000,
  sleep = sleepReal,
} = {}) {
  if (!projectKey) throw new Error("projectKey is required");
  if (!token) throw new Error("token is required (pass from env, never hardcode)");
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error(`timeoutMs must be a positive number, got: ${timeoutMs}`);
  const base = trimTrailingSlashes(baseUrl);
  const auth = "Basic " + Buffer.from(`${token}:`).toString("base64");

  async function getJson(path, params) {
    const url = new URL(base + path);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const res = await fetchImpl(url, {
          headers: { Authorization: auth, Accept: "application/json" },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.ok) return await res.json();
        const retryable = res.status === 429 || res.status >= 500;
        lastErr = new Error(`Sonar ${path} HTTP ${res.status}`);
        if (!retryable) throw lastErr;
      } catch (e) {
        if (e === lastErr && /^Sonar .* HTTP 4/.test(e.message) && !/HTTP 429/.test(e.message)) throw e;
        lastErr = (e?.name === "TimeoutError" || e?.name === "AbortError")
          ? new Error(`Sonar ${path} timed out after ${timeoutMs}ms`)
          : e instanceof Error ? e : new Error(String(e));
      }
      if (attempt < maxRetries) await sleep(backoffMs * 2 ** attempt);
    }
    throw lastErr;
  }

  async function fetchIssues() {
    const all = [];
    let total = Infinity;
    for (let page = 1; page <= maxPages && all.length < total; page++) {
      const payload = await getJson("/api/issues/search", {
        organization,
        componentKeys: projectKey,
        resolved: "false",
        ps: pageSize,
        p: page,
      });
      total = Number.isFinite(payload?.total) ? payload.total : (payload?.issues?.length ?? 0);
      const batch = parseSonarIssues(payload);
      if (batch.length === 0) break;
      all.push(...batch);
    }
    // Never hand back a silently truncated list: hitting the page cap
    // (or an empty page) while the server total is still uncovered
    // would let triage/gate decisions run on a partial issue set and
    // report a clean night that never saw the rest. Throw so the
    // supervisor records a poll failure and retries instead.
    if (all.length < total) {
      throw new Error(`Sonar issue list incomplete: fetched ${all.length} of ${total} (page cap ${maxPages} x ${pageSize}); refusing to plan on a partial list`);
    }
    return all;
  }

  async function fetchGate() {
    const payload = await getJson("/api/qualitygates/project_status", {
      organization,
      projectKey,
    });
    return parseQualityGate(payload);
  }

  return { fetchIssues, fetchGate };
}
