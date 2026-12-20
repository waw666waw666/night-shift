// Secret redaction for evidence logs and handover reports: turns credentials
// and long token-looking strings into [REDACTED] so a log or report can be
// shared without leaking secrets. Regex-based on plain text; non-string input
// is passed through untouched so callers can feed a value of unknown type.
export const REDACTED = "[REDACTED]";

// Bearer tokens (RFC 6750): "Bearer <token>".
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;

// Authorization header values ("authorization: <anything up to EOL>"), which
// covers Basic and custom schemes in addition to Bearer.
const AUTHORIZATION = /\bauthorization\s*:\s*[^\r\n]+/gi;

// password/passwd/api_key/apikey/token/secret assignments, both key=value and
// key: value forms, with bare or quoted values. Env-style names put the
// keyword in a middle segment (SONAR_TOKEN, OPENAI_API_KEY,
// AWS_SECRET_ACCESS_KEY), so allow separator-delimited segments on both
// sides; requiring the separator keeps prose like "tokenize: rarely" intact.
const SECRET_ASSIGNMENT =
  /\b(?:[A-Za-z0-9]+[_-])*(?:password|passwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|token|secret)(?:[_-][A-Za-z0-9]+)*\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;

// Cookie / Set-Cookie header values: session cookies are bearer credentials
// and fixer/check output routinely echoes request headers verbatim.
const COOKIE_HEADER = /\b(?:set-)?cookie\s*:[^\r\n]+/gi;

// PEM private-key blocks: mask the whole block, not just long lines, so a
// short or line-wrapped key body cannot survive in pieces.
const PEM_PRIVATE_KEY =
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;

// Well-known credential prefixes whose bodies can be shorter than the
// 32-char long-string matchers below (GitHub, OpenAI-style, AWS access key
// ids, Slack, Google API keys).
const KNOWN_PREFIX =
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-)?[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{20,})/g;

// JWTs (header.payload.signature, base64url): the segment-wise long-string
// matchers below would leave the payload segment and signature suffix in
// clear text (payload is merely base64, trivially decodable), so mask the
// whole three-segment token first.
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;

// URL userinfo passwords ("scheme://user:password@host"): fixer/check
// output routinely echoes clone or API URLs with embedded credentials,
// which no assignment/header pattern catches.
const URL_USERINFO = /(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+(@)/gi;

// Long hex/base64-looking strings (32+ chars): hashes, session ids, shared
// secrets. Lookarounds (not \b) make the base64 matcher catch runs that begin
// with `+`/`/` or end in `=` padding, which are non-word chars at boundaries.
const LONG_HEX = /\b[0-9A-Fa-f]{32,}\b/g;
const LONG_B64 = /(?<![A-Za-z0-9+/=])[A-Za-z0-9+/]{32,}={0,2}(?![A-Za-z0-9+/=])/g;

export function redactSecrets(text) {
  if (typeof text !== "string") return text;
  return text
    .replace(PEM_PRIVATE_KEY, () => REDACTED)
    .replace(KNOWN_PREFIX, () => REDACTED)
    .replace(COOKIE_HEADER, () => REDACTED)
    .replace(JWT, () => REDACTED)
    .replace(URL_USERINFO, (_, pre, at) => `${pre}${REDACTED}${at}`)
    .replace(BEARER_TOKEN, () => REDACTED)
    .replace(AUTHORIZATION, () => REDACTED)
    .replace(SECRET_ASSIGNMENT, () => REDACTED)
    .replace(LONG_HEX, () => REDACTED)
    .replace(LONG_B64, () => REDACTED);
}
