/**
 * Log redaction: credentials never reach a durable entry.
 *
 * Run: pnpm --filter @codent/core run validate:log-redaction
 */

import assert from "node:assert/strict";

import { AgentLog, redactLogValue, redactSecrets } from "../dist/dev.mjs";

const cases = [
  ["Authorization: Bearer sk-abcdef1234567890", /sk-|abcdef/],
  ["Authorization: Basic dXNlcjpwYXNzd29yZA==", /dXNlcjpwYXNzd29yZA/],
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
  // A quoted cookie value must not stop the rule at its first quote and leak the rest of the line.
  ['Cookie: session="abc123"; theme=dark', /abc123|theme=dark/],
  ['Cookie: "quotedSecret99"; theme=dark', /quotedSecret99|theme=dark/],
  ["Set-Cookie: sid='singleSecret88'; Path=/; HttpOnly", /singleSecret88|HttpOnly/],
  ["Cookie: session=abc123; token=def456", /abc123|def456/],
  // camelCase keys: the suffix rules required an `_` separator, so the OAuth/device-flow spellings
  // reached disk while `session_token` was masked.
  ["sessionToken: eyJhbGciOiJIUzI1NiJ9abc", /eyJhbGciOiJIUzI1NiJ9abc/],
  ["clientSecret=plainvalue456", /plainvalue456/],
  // `_`/`-` prefix boundaries must still reach the credential suffix (the lookbehind used to reject
  // both separators, leaving these env/JS/header-style spellings unmasked).
  ["_privateKey: plainvalue793", /plainvalue793/],
  ["x-privateKey: plainvalue794", /plainvalue794/],
  ["__secretKey: plainvalue795", /plainvalue795/],
  ["foo-signingKey: plainvalue796", /plainvalue796/],
  ["_sessionCookie: plainvalue797", /plainvalue797/],
  ["x-private-key: plainvalue801", /plainvalue801/],
  ["foo-signing-key=plainvalue802", /plainvalue802/],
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
  assert.equal(redactSecrets(out), out, `redaction is idempotent: ${input} -> ${out}`);
}

// Exact structure preservation: key, separator and JSON quotes survive the replacement.
assert.equal(redactSecrets("x-private-key: plainvalue801"), "x-private-key: [redacted]");
assert.equal(redactSecrets("foo-signing-key=plainvalue802"), "foo-signing-key=[redacted]");
assert.equal(
  redactSecrets('{"x-private-key":"plainvalue801","next":"visible"}'),
  '{"x-private-key":"[redacted]","next":"visible"}'
);
assert.equal(
  redactSecrets('{"api_key":"plainvalue123","next":"visible"}'),
  '{"api_key":"[redacted]","next":"visible"}'
);
assert.equal(
  redactSecrets('{"sessionToken":"eyJhbGciOiJIUzI1NiJ9abc","ok":1}'),
  '{"sessionToken":"[redacted]","ok":1}'
);
assert.equal(
  redactSecrets('{"password":"a\\"b","ok":1}'),
  '{"password":"[redacted]","ok":1}',
  "escaped quote inside a generic JSON secret value does not leak its tail"
);
assert.equal(redactSecrets('{"Authorization":"Bearer abcdefgh","ok":1}'), '{"Authorization":"[redacted]","ok":1}');
assert.equal(redactSecrets("Authorization: Bearer abcdefgh"), "Authorization: [redacted]");
assert.equal(redactSecrets("x-api-key: 'super-secret-key'"), "x-api-key: '[redacted]'");
assert.equal(redactSecrets("foo-signing-key='plainvalue802'"), "foo-signing-key='[redacted]'");

// Quoted JSON keys with unquoted (number) cookie values stop at the JSON field boundary instead of
// swallowing the rest of the line; a real Cookie header stays intentionally lossy for its line.
assert.equal(redactSecrets('{"cookie":123,"next":"visible"}'), '{"cookie":"[redacted]","next":"visible"}');
assert.equal(redactSecrets("{'cookie':123,'next':1}"), "{'cookie':'[redacted]','next':1}");
assert.equal(redactSecrets("Cookie: session=abc123; theme=dark\nnext=visible"), "Cookie: [redacted]\nnext=visible");

// Non-secrets stay readable.
assert.equal(redactSecrets("token count: 42"), "token count: 42");
assert.equal(redactSecrets("read_file src/index.ts"), "read_file src/index.ts");
assert.equal(redactSecrets('{"inputTokens":5}'), '{"inputTokens":5}', "a token COUNT is not a credential");
assert.equal(redactSecrets('{"mytoken":"visible"}'), '{"mytoken":"visible"}', "mytoken is not a token suffix");
assert.equal(redactSecrets('{"mycookie":"visible"}'), '{"mycookie":"visible"}', "mycookie is not a cookie suffix");

// JSON cookie values with escaped quotes stay one redaction and keep their surrounding delimiters.
{
  const escaped = redactSecrets('{"cookie":"a\\"b","theme":"dark"}');
  assert.equal(escaped, '{"cookie":"[redacted]","theme":"dark"}', "escaped quote inside a JSON cookie value");
  assert.doesNotMatch(escaped, /a\\?"b/, "neither half of the escaped value leaks");

  const single = redactSecrets("{'cookie':'it\\'s-secret','ok':1}");
  assert.equal(single, "{'cookie':'[redacted]','ok':1}", "single-quoted escaped cookie value");

  const header = redactSecrets('Cookie: session="abc123"; theme=dark\nnext=visible');
  assert.equal(header, "Cookie: [redacted]\nnext=visible", "a header line stops at the newline");
  assert.doesNotMatch(header, /abc123|theme=dark/, "the quoted multi-cookie tail is redacted too");
}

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
  // table covers it instead (`(?:^|[_-])` + `[_-]?` under `/i` matches bare, snake_case and
  // hyphenated spellings). The two tables must stay in sync.
  privateKey: "secret",
  accessKey: "secret",
  signingKey: "secret",
  private_key: "secret",
  // Hyphen- and underscore-prefixed spellings are recognized by the suffix table too.
  "x-private-key": "secret",
  _sessionCookie: "secret",
  __secretKey: "secret",
  "foo-signingKey": "secret",
  // `Pwd` suffix is recognized in camelCase object keys; lowercase `mytoken` / `mycookie` are
  // ordinary words (the boundary is explicit, not a substring match).
  dbPwd: "secret",
  adminPwd: "secret",
  mytoken: "visible-token-word",
  mycookie: "visible-cookie-word",
  myToken: "secret",
  myCookie: "secret",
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
assert.equal(data["x-private-key"], "[redacted]", "hyphen-separated object keys are masked by the suffix table");
assert.equal(data._sessionCookie, "[redacted]", "an underscore-prefixed cookie key is masked");
assert.equal(data.__secretKey, "[redacted]", "a double-underscore-prefixed secret key is masked");
assert.equal(data["foo-signingKey"], "[redacted]", "a hyphen-prefixed camelCase key is masked");
assert.equal(data.dbPwd, "[redacted]", "dbPwd is covered by the camelCase Pwd suffix");
assert.equal(data.adminPwd, "[redacted]");
assert.equal(data.mytoken, "visible-token-word", "mytoken is not a credential key (substring boundary)");
assert.equal(data.mycookie, "visible-cookie-word", "mycookie is not a credential key (substring boundary)");
assert.equal(data.myToken, "[redacted]");
assert.equal(data.myCookie, "[redacted]");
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
