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
// key: value forms, with bare or quoted values. The leading \b lets header
// keys like x-api-key and apostrophe-free prose still be caught.
const SECRET_ASSIGNMENT =
  /\b(?:password|passwd|api[_-]?key|apikey|token|secret)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi;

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
    .replace(JWT, () => REDACTED)
    .replace(URL_USERINFO, (_, pre, at) => `${pre}${REDACTED}${at}`)
    .replace(BEARER_TOKEN, () => REDACTED)
    .replace(AUTHORIZATION, () => REDACTED)
    .replace(SECRET_ASSIGNMENT, () => REDACTED)
    .replace(LONG_HEX, () => REDACTED)
    .replace(LONG_B64, () => REDACTED);
}
