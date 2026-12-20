import { test } from "node:test";
import assert from "node:assert/strict";
import { redactSecrets } from "../src/redact.mjs";

test("masks Bearer tokens", () => {
  const out = redactSecrets("Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
  assert.ok(!out.includes("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"));
  assert.match(out, /\[REDACTED\]/);
});

test("masks Authorization header values (Basic scheme)", () => {
  const b64 = "dXNlcjpwYXNzd29yZA==";
  const out = redactSecrets(`authorization: Basic ${b64}\nnext line`);
  assert.ok(!out.includes(b64));
  assert.ok(out.includes("next line"));
  assert.match(out, /\[REDACTED\]/);
});

test("masks password/passwd assignments (key=value and key: value)", () => {
  const out = redactSecrets("password=hunter2, passwd: s3cr3t, user=admin");
  assert.ok(!out.includes("hunter2"));
  assert.ok(!out.includes("s3cr3t"));
  assert.ok(out.includes("admin"));
});

test("masks api_key/apikey/token/secret assignments in both forms", () => {
  const out = redactSecrets(
    'api_key: "sk-live-abcdefgh", apikey = ABCDEFGHIJKLMNOP, token=sk-abc123, secret = "s3cr3t!"',
  );
  assert.ok(!out.includes("sk-live-abcdefgh"));
  assert.ok(!out.includes("ABCDEFGHIJKLMNOP"));
  assert.ok(!out.includes("sk-abc123"));
  assert.ok(!out.includes("s3cr3t"));
});

test("leaves non-secret assignments and short values intact", () => {
  const input = "retries=3, path=/tmp/x.log, tokenize: rarely";
  assert.equal(redactSecrets(input), input);
});

test("masks long hex strings (32+ chars)", () => {
  const hex = "deadbeef0123456789abcdef0123456789abcdef0123456789abcdef";
  const out = redactSecrets(`commit ${hex}`);
  assert.ok(!out.includes(hex));
  assert.match(out, /\[REDACTED\]/);
});

test("masks long base64-looking strings (32+ chars)", () => {
  const b64 = "QQ0eDfFzVGhpc0lzTXlTZWNyZXRLZXlTdHJpbmcxMjM0NTY3ODkwMTI=";
  const out = redactSecrets(`replay token ${b64}`);
  assert.ok(!out.includes(b64));
  assert.match(out, /\[REDACTED\]/);
});

test("passes non-string input through unchanged", () => {
  assert.equal(redactSecrets(42), 42);
  assert.equal(redactSecrets(null), null);
  assert.equal(redactSecrets(undefined), undefined);
  assert.deepEqual(redactSecrets({ token: "abc" }), { token: "abc" });
});

test("masks whole JWTs and URL userinfo passwords", () => {
  const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";
  const out = redactSecrets(`session ${jwt} clone https://user:hunter2pass@example.com/repo.git plain https://example.com/no-creds`);
  assert.ok(!out.includes("eyJzdWIiOiIxMjM0NTY3ODkwIn0"), "JWT payload must not survive");
  assert.ok(!out.includes("adQssw5c"), "JWT signature suffix must not survive");
  assert.ok(!out.includes("hunter2pass"), "URL password must not survive");
  assert.ok(out.includes("https://user:[REDACTED]@example.com/repo.git"));
  assert.ok(out.includes("https://example.com/no-creds"), "credential-free URLs stay intact");
});

test("masks env-style secret names, cookie headers, PEM blocks, known prefixes", () => {
  const input = [
    "SONAR_TOKEN=squ_abc123def456",
    "OPENAI_API_KEY=sk-proj-abc123def456ghi789",
    "export AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "Cookie: session=abc123def456; theme=dark",
    "-----BEGIN PRIVATE KEY-----\nMIIBVAIBADANBg==\n-----END PRIVATE KEY-----",
    "AKIAIOSFODNN7EXAMPLE xoxb-1234-5678-abcdefghijklmnop",
    "tokenize: rarely, retries=3",
  ].join("\n");
  const out = redactSecrets(input);
  for (const leaked of ["squ_abc123def456", "sk-proj-abc123def456ghi789",
    "wJalrXUtnFEMI", "abc123def456; theme", "MIIBVAIBADANBg",
    "AKIAIOSFODNN7EXAMPLE", "xoxb-1234-5678"]) {
    assert.ok(!out.includes(leaked), `must not leak ${leaked}`);
  }
  assert.ok(out.includes("tokenize: rarely, retries=3"), "prose stays intact");
});
