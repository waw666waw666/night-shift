// Patch applier: the only code path allowed to write fixes to disk.
// The model (Tirion) only *proposes* {file, find, replace}; this layer
// validates and applies. Guardrails, in order:
//  - target must resolve inside the workspace (no ../ escape, no symlink
//    escape via realpath when the file exists)
//  - sensitive paths are never auto-edited (.env*, keys, .git/, CI config,
//    lockfiles) — those route to the morning human list via a thrown error
//  - `find` must occur exactly once (0 = stale proposal, >1 = ambiguous)
//  - patch size is capped; a night fix is small by definition (triage
//    already routed anything big to humans)
//  - write is atomic-ish: original kept in memory, on any failure after
//    write starts the original bytes are restored before rethrowing
// A thrown error is the contract: runner/supervisor route the item to the
// human list with the reason, the shift never crashes on a bad proposal.
import { readFileSync, writeFileSync, realpathSync, statSync } from "node:fs";
import { resolve, relative, sep, basename } from "node:path";

// Segment-aware: a nested checkout's .git/config (core.fsmonitor /
// hooksPath = code execution on the next git run), a nested
// .github/workflows file, or an id_ed25519 key must be refused exactly
// like their top-level counterparts — anchoring to ^ let all three
// through whenever the workspace contained a subdirectory.
const SENSITIVE = [
  /^\.env($|\.)/i, /\.pem$/i, /\.key$/i, /\.p12$/i, /\.pfx$/i,
  /^id_(rsa|ed25519|ecdsa|dsa)/i, /credentials/i,
  /secret/i, /(^|\/)\.git(\/|$)/, /(^|\/)\.github\/workflows\//,
  /(^|\/)\.ssh\//,
  /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml)$/,
  // Credential dotfiles the .env pattern misses: .envrc (direnv exports),
  // .npmrc/_authToken, .netrc, .pypirc carry live tokens, and
  // .docker/config.json / .kube/config / .aws / .gnupg hold registry,
  // cluster and cloud credentials. The proposer reads through this same
  // fence, so an unfenced one is also shown to the model verbatim.
  /^\.(envrc|npmrc|netrc|pypirc)$/i,
  /(^|\/)\.(docker|kube|aws|azure|gnupg)\//,
];

export function checkPatchPath(workspace, file) {
  if (!file || typeof file !== "string") throw new Error("proposal missing file");
  const root = resolve(workspace);
  const target = resolve(root, file);
  const rel = relative(root, target);
  if (rel.startsWith(".." + sep) || rel === ".." || resolve(rel) === rel && rel.startsWith(sep)) {
    throw new Error(`refusing patch outside workspace: ${file}`);
  }
  const relPosix = rel.split(sep).join("/");
  if (SENSITIVE.some((re) => re.test(relPosix) || re.test(basename(relPosix)))) {
    throw new Error(`refusing auto-edit of sensitive path: ${relPosix} (human review)`);
  }
  // Symlink escape: if the file exists, its real path must stay inside.
  try {
    const real = realpathSync(target);
    const realRel = relative(realpathSync(root), real);
    if (realRel.startsWith(".." + sep) || realRel === "..") {
      throw new Error(`refusing patch through symlink escaping workspace: ${file}`);
    }
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    throw new Error(`patch target does not exist: ${relPosix}`);
  }
  if (!statSync(target).isFile()) throw new Error(`patch target is not a file: ${relPosix}`);
  return { target, relPosix };
}

// Secret-content guard: path fence stops .env, but an ordinary source file
// can still carry a hardcoded credential (often the very Sonar issue being
// fixed). Sending the whole file to an external model would leak it, and a model
// patch must never introduce one either: proposer refuses to show such a
// file (zero fetch), applyPatch refuses a secret-looking replacement. Patterns are deliberately narrow
// (assignment with a quoted literal / known token shapes) so ordinary code
// mentioning "password" as a variable name still gets fixed.
const SECRET_PATTERNS = [
  /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/,
  /\b(?:password|passwd|api[_-]?key|secret|access[_-]?token|auth[_-]?token)\s*[:=]\s*["'][^"']{8,}["']/i,
];
export function containsSecretLike(text) {
  return SECRET_PATTERNS.some((re) => re.test(text));
}

// Binary guard: a NUL byte means this is not text a model patch can safely
// round-trip through utf8 — reading/writing it as text would silently
// corrupt bytes outside the patch. Refuse before anything is shown to a
// model or written; the item routes to the morning human list.
export function readTextFile(target, relPosix) {
  const buf = readFileSync(target);
  if (buf.includes(0)) {
    throw new Error(`refusing auto-edit of binary file: ${relPosix} (human review)`);
  }
  return buf.toString("utf8");
}

export function applyPatch({ workspace, file, find, replace, maxPatchBytes = 8192 }) {
  if (typeof find !== "string" || find.length === 0) throw new Error("proposal find must be non-empty");
  if (typeof replace !== "string") throw new Error("proposal replace must be a string");
  if (Buffer.byteLength(find) + Buffer.byteLength(replace) > maxPatchBytes) {
    throw new Error(`patch too large (${Buffer.byteLength(find) + Buffer.byteLength(replace)}B > ${maxPatchBytes}B): human review`);
  }
  if (find === replace) throw new Error("proposal is a no-op (find === replace)");
  if (find.includes("\0") || replace.includes("\0")) {
    throw new Error("proposal contains NUL byte (binary patch): human review");
  }
  if (containsSecretLike(replace)) {
    throw new Error("proposal would introduce a hardcoded secret: human review");
  }
  const { target, relPosix } = checkPatchPath(workspace, file);
  const original = readTextFile(target, relPosix);
  const occurrences = original.split(find).length - 1;
  if (occurrences === 0) throw new Error(`stale proposal: find text not present in ${relPosix}`);
  if (occurrences > 1) throw new Error(`ambiguous proposal: find text occurs ${occurrences}x in ${relPosix}`);
  const patched = original.replace(find, replace);
  try {
    writeFileSync(target, patched);
    // Verify what landed is byte-for-byte what we intended.
    if (readFileSync(target, "utf8") !== patched) throw new Error("post-write verification mismatch");
  } catch (e) {
    try { writeFileSync(target, original); } catch { /* surface original error */ }
    throw new Error(`patch failed and was rolled back for ${relPosix}: ${e.message}`);
  }
  return { file: relPosix, bytesBefore: Buffer.byteLength(original), bytesAfter: Buffer.byteLength(patched) };
}

// Adapt a model proposer to the fixer(item) contract runner/supervisor use.
// propose(item) -> {file, find, replace, summary?}; anything it returns is
// treated as untrusted until applyPatch validates it.
export function createPatchFixer({ workspace, propose }) {
  if (typeof propose !== "function") throw new Error("createPatchFixer needs a propose(item) function");
  return async (item) => {
    const proposal = await propose(item);
    if (!proposal) throw new Error("model returned no proposal");
    // Pick only the patch fields: spreading the untrusted proposal let it
    // carry its own `workspace` (writing outside the fence entirely) or a
    // huge `maxPatchBytes` (defeating the size cap) past applyPatch.
    const r = applyPatch({ workspace, file: proposal.file, find: proposal.find, replace: proposal.replace });
    const summary = typeof proposal.summary === "string" && proposal.summary && !containsSecretLike(proposal.summary) ? proposal.summary : undefined;
    return `patched ${r.file} (${r.bytesBefore}B -> ${r.bytesAfter}B)${summary ? `: ${summary}` : ""}`;
  };
}
