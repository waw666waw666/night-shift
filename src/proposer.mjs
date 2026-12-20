// Model proposer: asks an OpenAI-compatible chat endpoint (Tirion / free
// pools / Ollama all speak this shape) for ONE small patch per triaged
// issue. The model never writes disk — it returns strict JSON
// {file, find, replace, summary} or {decline: reason}, and fixer.mjs
// validates/applies. Anything unparseable, oversized, or declined throws,
// which runner/supervisor route to the morning human list.
// The API key travels only in the Authorization header: never in errors,
// never in the prompt, never logged.
import { checkPatchPath, readTextFile, containsSecretLike } from "./fixer.mjs";
const trimTrailingSlashes = (s) => { let out = String(s); while (out.endsWith("/")) out = out.slice(0, -1); return out; };

export { containsSecretLike };

const MAX_CONTEXT_BYTES = 32768;


export function buildPrompt(item, fileText) {
  return [
    "You are the overnight maintenance agent. Fix exactly one static-analysis issue with the smallest possible edit.",
    "Reply with ONLY a JSON object, no markdown fences, in one of two shapes:",
    '{"file":"<path>","find":"<exact existing text, occurring once>","replace":"<new text>","summary":"<one line>"}',
    '{"decline":"<why a human must do this>"}',
    "Rules: find must be copied verbatim from the file below and occur exactly once;",
    "change nothing unrelated; do not touch secrets, CI config, or lockfiles;",
    "if unsure, decline — a wrong unattended fix is worse than none.",
    "",
    `Issue: ${item.key ?? "?"} [${item.type ?? "?"} / ${item.severity ?? "?"}] ${item.message ?? ""}`,
    `File: ${item.component ?? item.file ?? "?"}` + (item.line ? ` line ${item.line}` : ""),
    "",
    "--- file content ---",
    fileText,
  ].join("\n");
}

export function parseProposal(text) {
  if (typeof text !== "string" || !text.trim()) throw new Error("model returned empty reply");
  // Tolerate one markdown fence pair; anything else must be bare JSON.
  let body = text.trim();
  if (body.startsWith("```")) {
    const nl = body.indexOf("\n");
    if (nl === -1) body = body.slice(3).replace(/^json/i, "");
    else body = body.slice(nl + 1);
    if (body.trimEnd().endsWith("```")) body = body.trimEnd().slice(0, -3);
  }
  let obj;
  try { obj = JSON.parse(body); } catch { throw new Error("model reply is not valid JSON (human review)"); }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("model reply is not a JSON object");
  if (obj.decline) throw new Error(`model declined: ${String(obj.decline).slice(0, 300)}`);
  for (const k of ["file", "find", "replace"]) {
    if (typeof obj[k] !== "string" || (k !== "replace" && !obj[k])) {
      throw new Error(`model proposal missing/invalid ${k} (human review)`);
    }
  }
  return { file: obj.file, find: obj.find, replace: obj.replace,
           summary: typeof obj.summary === "string" ? obj.summary.slice(0, 200) : undefined };
}

export function createModelProposer({
  workspace, baseUrl, apiKey, model,
  fetchFn = fetch, timeoutMs = 120000, maxRetries = 2,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const missing = [];
  if (!workspace) missing.push("workspace");
  if (!baseUrl) missing.push("baseUrl");
  if (!model) missing.push("model");
  if (missing.length) throw new Error(`createModelProposer missing: ${missing.join(", ")}`);
  const url = `${trimTrailingSlashes(baseUrl)}/chat/completions`;

  return async (item) => {
    const file = item?.component ?? item?.file;
    if (!file) throw new Error("issue has no component/file to patch (human review)");
    // Reuse the fixer's path fence before reading: sensitive/outside files
    // are never even shown to the model.
    const { target, relPosix } = checkPatchPath(workspace, file);
    const fileText = readTextFile(target, relPosix); // binary never shown to model
    if (containsSecretLike(fileText)) {
      throw new Error(`file appears to contain a hardcoded secret (${relPosix}): not sent to model, human review`);
    }
    if (Buffer.byteLength(fileText) > MAX_CONTEXT_BYTES) {
      throw new Error(`file too large for unattended context (${relPosix}): human review`);
    }
    const payload = JSON.stringify({
      model, temperature: 0,
      messages: [{ role: "user", content: buildPrompt(item, fileText) }],
    });
    let lastErr;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const res = await fetchFn(url, {
          method: "POST",
          headers: { "content-type": "application/json",
                     ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
          body: payload,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.status === 429 || res.status >= 500) {
          lastErr = new Error(`model endpoint HTTP ${res.status}`);
          if (attempt < maxRetries) { await sleep(1000 * 2 ** attempt); continue; }
          throw lastErr;
        }
        if (!res.ok) throw new Error(`model endpoint HTTP ${res.status} (not retrying)`);
        const data = await res.json();
        const content = data?.choices?.[0]?.message?.content;
        const proposal = parseProposal(content);
        if (proposal.file !== relPosix && proposal.file !== file) {
          throw new Error(`model proposed a different file (${proposal.file} != ${relPosix}): human review`);
        }
        return { ...proposal, file: relPosix };
      } catch (e) {
        // Network/timeout errors retry; parse/decline/fence errors do not.
        if (/not valid JSON|declined|missing\/invalid|different file|not retrying|empty reply|not a JSON/.test(e.message)) throw e;
        lastErr = e;
        if (attempt < maxRetries) { await sleep(1000 * 2 ** attempt); continue; }
        throw new Error(`model endpoint unreachable after ${maxRetries + 1} attempts: ${e.message}`);
      }
    }
    throw lastErr;
  };
}
