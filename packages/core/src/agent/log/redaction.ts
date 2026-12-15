/**
 * Redaction at the log seam.
 *
 * Logs retain 14 days and users paste them into issues. Tool inputs, provider error bodies and
 * `extension:log` strings are arbitrary text, so a key/token can reach disk unless the one builder
 * every writer passes through masks it. Patterns are deliberately conservative: a false positive
 * costs a few characters, a false negative leaks a credential.
 */

import { sliceAtCodePoint, truncateText } from "../../utils/text-truncation.js";

/**
 * camelCase credential suffixes, defined once for the text rule and the key table.
 *
 * `Key` alone is deliberately absent: it matched `sortKey` / `cacheKey` / `publicKey`, erasing
 * non-secret values (and for a public key, masking only the algorithm prefix). The compounds that
 * do carry a credential are listed explicitly.
 */
const CAMEL_SECRET_SUFFIX =
  "Token|Secret|Password|Passwd|apiKey|ApiKey|APIKey|accessKey|AccessKey|secretKey|SecretKey|privateKey|PrivateKey|signingKey|SigningKey";

const STRING_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  // Private keys first: they span lines and would otherwise be partly consumed by later rules.
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g,
    "[redacted private key]",
  ],
  // A tool-input preview is truncated, so an END marker is often cut off — redact the rest.
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*/g, "[redacted private key]"],
  // Authorization: Bearer xxx / x-api-key: xxx / api_key=xxx. `["']?` after the key covers JSON
  // (`{"api_key":"…"}`), whose quote used to sit between the key and the `:` and defeat the rule.
  [/(authorization["']?\s*[:=]\s*)["']?(?:bearer\s+)?[^\s"',;}]+/gi, "$1[redacted]"],
  [/(x-api-key["']?\s*[:=]\s*)["']?[^\s"',;}]+/gi, "$1[redacted]"],
  [
    /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|pwd)["']?\s*[:=]\s*)["']?[^\s"',;}]+/gi,
    "$1[redacted]",
  ],
  // Env-style keys: AWS_SECRET_ACCESS_KEY=…, GITHUB_TOKEN=…, DEPLOY_KEY=… (the generic rule above
  // requires the keyword to be followed immediately by `:`/`=`, which `_` breaks).
  [
    /(\b[A-Za-z0-9_]*(?:_KEY|_TOKEN|_SECRET|_SECRET_ACCESS_KEY|_PASSWORD|_PASS|_PWD)\s*["']?\s*[:=]\s*)["']?[^\s"',;}]+/gi,
    "$1[redacted]",
  ],
  // camelCase keys: `{"sessionToken":"…"}`, `idToken=…`, `clientSecret: …`, `apiKey: …`. The suffix
  // rules above require an `_` separator, so the OAuth/device-flow spelling reached disk while the
  // same value under `session_token` was masked.
  //
  // The prefix is OPTIONAL so a name that IS the suffix (`privateKey`) is reachable at all. The suffix
  // list is explicit rather than `Key`: that also matched `sortKey` / `cacheKey` / `publicKey`.
  [
    new RegExp(`(\\b(?:[A-Za-z][A-Za-z0-9_]*)?(?:${CAMEL_SECRET_SUFFIX})\\s*["']?\\s*[:=]\\s*)["']?[^\\s"',;}]+`, "g"),
    "$1[redacted]",
  ],
  // Cookie headers. The key-name table already masks a `cookie` FIELD, but a header line or a
  // `Set-Cookie:` echoed in a provider error is free text and had no rule at all.
  [/(\b(?:set-)?cookie\s*[:=]\s*)[^\n"']+/gi, "$1[redacted]"],
  // Well-known token shapes even without a key name.
  [
    /\b(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|glpat-[A-Za-z0-9_-]{8,}|npm_[A-Za-z0-9]{8,})\b/g,
    "[redacted]",
  ],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[redacted]"],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[redacted]"],
  // JWT (three base64url segments) and credentials embedded in a URL.
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[redacted]"],
  // Bounded scheme length: `[a-z0-9+.-]*` before a literal `://` backtracks quadratically on a
  // long scheme-like token, and this runs on raw (pre-truncation) tool output.
  [/(\b[a-z][a-z0-9+.-]{0,20}:\/\/)[^\s/@:]+:[^\s/@]+@/gi, "$1[redacted]@"],
  // Query-string credentials.
  [/([?&](?:api[_-]?key|access_token|refresh_token|token|key)=)[^&\s]+/gi, "$1[redacted]"],
];

const SENSITIVE_KEY =
  /^(?:authorization|cookie|set-cookie|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|pwd)$/i;
const SENSITIVE_KEY_SUFFIX =
  /(?:^|_)(?:api[_-]?key|access[_-]?key|private[_-]?key|signing[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|secret|secret_access_key|password|passwd|pwd)$/i;
/**
 * The same suffixes in camelCase (`sessionToken`, `idToken`, `clientSecret`, `APIKey`).
 *
 * JS/JSON clients spell them without the separator the rule above requires, and those values leaked
 * past BOTH the key table and the free-text rules (which now cover the `key: value` shape too).
 * `[A-Za-z]` on purpose: requiring a lowercase letter before the suffix missed the all-caps prefix
 * spelling (`APIKey`), which is common in env-ish JSON.
 *
 * This only covers names that HAVE a prefix letter (`clientPrivateKey`). A name that is the suffix
 * itself (`privateKey`, `accessKey`) is unreachable here, and `SENSITIVE_KEY_SUFFIX` covers it: its
 * `(?:^|_)` + `[_-]?` shape matches both the bare and the snake_case spelling under `/i`.
 */
const SENSITIVE_KEY_CAMEL = new RegExp(`[A-Za-z](?:${CAMEL_SECRET_SUFFIX})$`);

/** Mask credentials in free text. Idempotent (a redacted value no longer matches). */
export function redactSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of STRING_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/**
 * How much text ONE redaction pass scans, regardless of the field it is redacting.
 *
 * Redaction must run BEFORE the output cut (a key split at the cut is no longer recognizable), but
 * thirteen patterns over an unbounded provider body run on the agent's own synchronous path:
 * `ctx.logger.info(<2 MB body>)` would pay for the whole string to keep 400 characters. The window
 * is far past every output cut below, so the property that matters — seeing the secret whole — is
 * preserved. Shared by `message`, `data`, `tags` and the payload previews so no field can quietly
 * grow an unbounded scan; callers that keep less text pass a smaller window (`payload.ts` uses 3200
 * for a 200-char preview).
 */
const REDACTION_SCAN_CHARS = 6_400;

/** Bound a value for the redaction pass WITHOUT cutting it to its final display size. */
export function boundForRedaction(text: string, scanChars = REDACTION_SCAN_CHARS): string {
  if (text.length <= scanChars) return text;
  // `sliceAtCodePoint`, not a bare `slice`: a cut between the halves of an astral character leaves a
  // lone surrogate in the JSONL line. The window is now shared by every text field, so this is the
  // single place that has to get it right.
  return `${sliceAtCodePoint(text, scanChars)} [truncated]`;
}

function isSensitiveKey(key: string): boolean {
  // The bridge encodes a large value as `<key>Bytes` + `<key>Preview`. The SEAM sees the encoded name,
  // so a credential field's preview has to be recognized here — the preview text carries no key of its
  // own for the free-text rules to match against. (`Bytes` is only a number and stays.)
  const name = key.endsWith("Preview") ? key.slice(0, -"Preview".length) : key;
  return SENSITIVE_KEY.test(name) || SENSITIVE_KEY_SUFFIX.test(name) || SENSITIVE_KEY_CAMEL.test(name);
}

const MAX_LOG_DATA_DEPTH = 8;
const MAX_LOG_DATA_ARRAY = 50;
const MAX_LOG_DATA_KEYS = 50;
const MAX_LOG_DATA_STRING = 4_000;
const MAX_LOG_DATA_CHARS = 64_000;
/**
 * Total values visited, across the whole walk.
 *
 * The character budget alone bounded only STRINGS: a 50-key × 8-deep object of numbers/booleans has
 * no strings to charge and could recurse 50^8 times — on `AgentLog.log`'s synchronous path, so a host
 * writing one nested `data` object could stall the agent. Nodes are the axis that bounds the walk
 * itself; characters still bound its output size.
 */
const MAX_LOG_DATA_NODES = 2_000;

interface LogDataBudget {
  remaining: number;
  nodes: number;
}

/**
 * Redact strings recursively in log `data`.
 *
 * Objects keep their shape (a reader can see that a field existed) but a sensitive key's value is
 * replaced wholesale. Depth, array length, key count, total characters AND the per-string scan are
 * all bounded: `data` is not routed through the bridge's `summarizePayload`, so a specialized handler
 * (or a host's direct write) could otherwise persist an arbitrarily large JSONL line — and pay for
 * thirteen regexes over it on the synchronous path. The scan window is larger than the output cut,
 * so a secret split at the cut is still seen first (see {@link boundForRedaction}).
 */
export function redactLogValue(
  value: unknown,
  depth = 0,
  ancestors = new WeakSet<object>(),
  budget: LogDataBudget = { remaining: MAX_LOG_DATA_CHARS, nodes: MAX_LOG_DATA_NODES }
): unknown {
  if (depth > MAX_LOG_DATA_DEPTH) return "[redacted-depth]";
  if (budget.remaining <= 0 || budget.nodes <= 0) return "[redacted-budget]";
  budget.nodes -= 1;
  if (typeof value === "string") {
    const text = truncateText(redactSecrets(boundForRedaction(value)), MAX_LOG_DATA_STRING);
    budget.remaining -= text.length;
    return text;
  }
  // Functions are not JSON values and are dropped: a surviving own `toJSON` would be invoked by
  // `JSON.stringify` in the sink AFTER redaction/budgeting, writing its raw return value outside
  // both the secret scan and the size cap.
  if (typeof value === "function") return undefined;
  // `ancestors` is the CURRENT path, not every object ever seen. A true cycle is returned as a
  // fresh self-referential placeholder: the serializer still rejects the whole entry (the
  // documented contract: an unserializable value is dropped, never written as a placeholder), but
  // returning the ORIGINAL object would let `JSON.stringify` invoke a surviving own `toJSON` after
  // redaction and bypass the secret scan/budget. A DAG — the same object referenced twice on
  // sibling branches — is NOT a cycle, so it is walked again and redacted at both occurrences
  // instead of the second one leaking because the first put it in a global `seen` set.
  const cyclicPlaceholder = (): unknown => {
    const marker: Record<string, unknown> = {};
    marker.self = marker;
    return marker;
  };
  if (Array.isArray(value)) {
    if (ancestors.has(value)) return cyclicPlaceholder();
    ancestors.add(value);
    const kept = value.slice(0, MAX_LOG_DATA_ARRAY);
    const out = kept.map((item) => redactLogValue(item, depth + 1, ancestors, budget));
    if (value.length > MAX_LOG_DATA_ARRAY) {
      out.push(`[... ${value.length - MAX_LOG_DATA_ARRAY} items omitted]`);
    }
    ancestors.delete(value);
    return out;
  }
  if (value && typeof value === "object") {
    if (ancestors.has(value)) return cyclicPlaceholder();
    ancestors.add(value);
    const out: Record<string, unknown> = {};
    // An `Error`'s `name`/`message`/`stack` are own NON-enumerable (or prototype) fields, so the
    // property walk below cannot see them — and without this the whole error was `{}`. Add them
    // explicitly through the string branch: a message routinely echoes a provider body
    // (`api_key=…`, `Authorization: Bearer …`, URL credentials), and returning it raw wrote that to
    // disk unredacted and outside the 64 KB budget.
    //
    // Own ENUMERABLE fields are still walked below (a `FileError` carries `code`/`path`): dropping
    // them lost which failure it was, which is the diagnostic value of logging the error at all.
    if (value instanceof Error) {
      for (const key of ["name", "message", "stack"] as const) {
        const field = readField(value, key);
        if (typeof field === "string" && field.length > 0) {
          out[key] = redactLogValue(field, depth + 1, ancestors, budget);
        }
      }
      // `cause` is own but non-enumerable, so the property walk cannot see it — and it is the
      // underlying OS/provider failure that makes the log row diagnostic. Recursed through the same
      // budget/ancestor rules (a self-referential cause is caught by `ancestors`).
      const cause = readField(value, "cause");
      if (cause !== undefined) out.cause = redactLogValue(cause, depth + 1, ancestors, budget);
    }
    let entries: [string, unknown][] = [];
    try {
      entries = Object.entries(value as Record<string, unknown>);
    } catch {
      // One throwing getter must not lose the row; the fields captured above still describe it.
    }
    const isError = value instanceof Error;
    for (const [key, item] of entries.slice(0, MAX_LOG_DATA_KEYS)) {
      // Only an Error's own fields are duplicated by the explicit capture above; a plain object's
      // `name`/`message`/`stack` are ordinary data and must survive.
      if (isError && (key === "name" || key === "message" || key === "stack" || key === "cause")) continue;
      // Functions cannot be serialized and an own `toJSON` FUNCTION would be invoked by the sink's
      // `JSON.stringify` after redaction. A plain string/number field merely named `toJSON` is data.
      if (typeof item === "function") continue;
      if (isSensitiveKey(key)) {
        out[key] = "[redacted]";
        continue;
      }
      const redacted = redactLogValue(item, depth + 1, ancestors, budget);
      if (redacted !== undefined) out[key] = redacted;
    }
    if (entries.length > MAX_LOG_DATA_KEYS) {
      out.__omittedKeys = entries.length - MAX_LOG_DATA_KEYS;
    }
    ancestors.delete(value);
    return out;
  }
  return value;
}

/** Read one field without letting a throwing getter abort the log row. */
function readField(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}
