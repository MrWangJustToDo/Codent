/**
 * Log redaction: credentials never reach a durable entry.
 *
 * Run: pnpm --filter @codent/core run validate:log-redaction
 */

import assert from "node:assert/strict";

import { AgentLog, redactLogValue, redactSecrets } from "../dist/dev.mjs";

const cases = [
  ["Authorization: Bearer sk-abcdef1234567890", /sk-|abcdef/],
  ["x-api-key: super-secret-key", /super-secret-key/],
  ["api_key=AIzaSyD-1234567890", /AIzaSyD/],
  ["password: hunter2", /hunter2/],
  ["GET https://example.test/?token=abc123&x=1", /abc123/],
  ["ghp_abcdefghijklmnop", /ghp_/],
  // JSON keeps a quote between the key and the `:`, which used to defeat the key-name rules.
  ['{"api_key":"plainvalue123"}', /plainvalue123/],
  ["postgres://user:s3cretpass@db.test/app", /s3cretpass/],
  ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop", /eyJhbGci/],
  ["-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----", /MIIEowIBAAKCAQEA/],
  // A truncated tool-output preview cuts the END marker off; the header alone must redact the rest.
  ["-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA", /MIIEowIBAAKCAQEA/],
  // Cookie headers are free text: the key-name table masks a `cookie` FIELD, and the echoed header
  // in a provider error was the uncovered half.
  ["Cookie: session=abc123; theme=dark", /abc123/],
  ["Set-Cookie: sid=deadbeef; Path=/", /deadbeef/],
  // camelCase keys: the suffix rules required an `_` separator, so the OAuth/device-flow spellings
  // reached disk while `session_token` was masked.
  ["sessionToken: eyJhbGciOiJIUzI1NiJ9abc", /eyJhbGciOiJIUzI1NiJ9abc/],
  ["clientSecret=plainvalue456", /plainvalue456/],
  // Bare compound names: the suffix IS the whole key, so the old `[A-Za-z]` prefix requirement made
  // every one of these unreachable — including the spellings the suffix table explicitly lists.
  ['{"privateKey":"plainvalue789"}', /plainvalue789/],
  ['{"accessKey":"plainvalue790"}', /plainvalue790/],
  ["signingKey: plainvalue791", /plainvalue791/],
  ["private_key: plainvalue792", /plainvalue792/],
  // A bare lowercase `token` only matched the KEY table, so a flattened preview that carries the
  // field as text (`{"token":"…"}`) reached disk unmasked.
  ['{"token":"plainvalue795"}', /plainvalue795/],
];
for (const [input, leak] of cases) {
  const out = redactSecrets(input);
  assert.match(out, /\[redacted(\]| private key\])/, `must redact: ${input}`);
  assert.doesNotMatch(out, leak, `must not leak: ${input} -> ${out}`);
}

// Non-secrets stay readable.
assert.equal(redactSecrets("token count: 42"), "token count: 42");
assert.equal(redactSecrets("read_file src/index.ts"), "read_file src/index.ts");
assert.equal(redactSecrets('{"inputTokens":5}'), '{"inputTokens":5}', "a token COUNT is not a credential");

const data = redactLogValue({
  apiKey: "secret",
  password: "secret",
  nested: { access_token: "secret", ok: "visible" },
  items: [{ secret: "secret", name: "item" }],
  text: "Authorization: Bearer abcdefgh",
  // camelCase / all-caps-prefix key spellings (JS + JSON clients), see `SENSITIVE_KEY_CAMEL`.
  sessionToken: "secret",
  idToken: "secret",
  APIKey: "secret",
  // A bare compound name has no prefix letter, so `SENSITIVE_KEY_CAMEL` cannot see it; the suffix
  // table covers it instead (`(?:^|_)` + `[_-]?` under `/i` matches both `privateKey` and
  // `private_key`). The two tables must stay in sync.
  privateKey: "secret",
  accessKey: "secret",
  signingKey: "secret",
  private_key: "secret",
});
assert.equal(data.apiKey, "[redacted]");
assert.equal(data.password, "[redacted]");
assert.equal(data.nested.access_token, "[redacted]");
assert.equal(data.sessionToken, "[redacted]", "camelCase token keys are masked");
assert.equal(data.idToken, "[redacted]");
assert.equal(data.APIKey, "[redacted]", "an all-caps prefix spelling is masked too");
assert.equal(data.privateKey, "[redacted]", "a bare compound name is masked by the suffix table");
assert.equal(data.accessKey, "[redacted]");
assert.equal(data.signingKey, "[redacted]");
assert.equal(data.private_key, "[redacted]", "snake_case spellings are covered by the suffix table");
// …without swallowing ordinary readings of the word.
assert.equal(redactSecrets("monkey: 3"), "monkey: 3");
assert.equal(data.nested.ok, "visible");
assert.equal(data.items[0].secret, "[redacted]");
assert.equal(data.items[0].name, "item");
assert.equal(data.text, "Authorization: [redacted]");

// The bridge encodes a large value as `<key>Bytes` + `<key>Preview`, and the seam sees the ENCODED
// name; the preview text alone carries no key for the free-text rules to match.
{
  const preview = redactLogValue({ privateKeyPreview: "hunter2", privateKeyBytes: 7 });
  assert.equal(preview.privateKeyPreview, "[redacted]", "an encoded preview of a credential field is masked");
  assert.equal(preview.privateKeyBytes, 7, "…while the byte count stays for diagnostics");
}

// Functions cannot be JSON values, and an own `toJSON` would be invoked by the sink AFTER redaction,
// writing its raw return outside both the secret scan and the size budget. Both must be dropped.
{
  const tricky = redactLogValue({
    toJSON: () => "sk-should-never-reach-disk",
    note: { toJSON: "plain data named toJSON" },
    fn: () => "secret",
    nested: { toJSON: () => "another-secret" },
    ok: "visible",
  });
  assert.equal("toJSON" in tricky, false, "an own toJSON function is stripped");
  assert.equal("fn" in tricky, false, "a function value is stripped");
  assert.equal("toJSON" in tricky.nested, false, "nested toJSON is stripped too");
  assert.equal(tricky.note.toJSON, "plain data named toJSON", "a non-function toJSON field is ordinary data");
  assert.equal(
    JSON.stringify(tricky),
    '{"note":{"toJSON":"plain data named toJSON"},"nested":{},"ok":"visible"}',
    "no function survives to JSON.stringify"
  );
  const cyclic = { toJSON: () => "sk-cyclic-secret", nested: {} };
  cyclic.self = cyclic;
  const redactedCycle = redactLogValue(cyclic);
  assert.throws(() => JSON.stringify(redactedCycle), /circular/i, "a cycle still rejects the entry");
  assert.equal("toJSON" in redactedCycle, false, "a cyclic object does not retain its toJSON function");
}

// An Error nested in `data` keeps its diagnostic fields, and its message is still redacted.
{
  const cause = new Error("provider said api_key=supersecret");
  cause.name = "FileError";
  cause.code = "permission_denied";
  cause.path = "/workspace/secret";
  const out = redactLogValue({ cause });
  assert.equal(out.cause.name, "FileError");
  assert.equal(out.cause.code, "permission_denied", "the failure code is the diagnostic value");
  assert.equal(out.cause.path, "/workspace/secret");
  assert.doesNotMatch(out.cause.message, /supersecret/, "the message goes through redaction");
  assert.equal(out.cause.stack !== undefined, true, "the stack is preserved");

  // Non-enumerable `cause` is the underlying failure; it is diagnostic and must survive redaction.
  const inner = new Error("underlying EACCES");
  const outer = new Error("write failed", { cause: inner });
  const nested = redactLogValue({ err: outer });
  assert.equal(nested.err.message, "write failed");
  assert.equal(nested.err.cause.message, "underlying EACCES");
}

// The seam redacts regardless of which writer produced the entry.
{
  let captured;
  const log = new AgentLog({ minLevel: "debug" });
  log.attachSink({ handleEntry: (entry) => (captured = entry) });
  log.info("tool", "run: Authorization: Bearer abcdefgh", { apiKey: "secret", command: "git status" });
  assert.equal(captured.message, "run: Authorization: [redacted]");
  assert.equal(captured.data.apiKey, "[redacted]");
  assert.equal(captured.data.command, "git status");

  log.error("llm", "provider failed", new Error("x-api-key: supersecret"), { token: "secret" });
  assert.match(captured.error.message, /\[redacted\]/);
  assert.doesNotMatch(captured.error.message, /supersecret/);
  assert.equal(captured.data.token, "[redacted]");
}

console.log("log redaction validation passed");
