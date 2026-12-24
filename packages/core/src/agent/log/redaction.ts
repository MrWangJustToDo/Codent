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
 * do carry a credential are listed explicitly (`Pwd` covers `dbPwd`, matching `pwd` in the
 * separator table).
 */
const CAMEL_SECRET_SUFFIX =
  "Token|Secret|Password|Passwd|Pwd|Cookie|apiKey|ApiKey|APIKey|accessKey|AccessKey|secretKey|SecretKey|privateKey|PrivateKey|signingKey|SigningKey";

type StringPatternReplacement = string | ((match: string, ...groups: string[]) => string);

/**
 * A key/value value: a quoted literal (escaped quotes kept whole so a JSON preview stays valid), or
 * an unquoted token. Used with {@link redactKeyValue}, which re-emits the opening quote so the
 * pattern preserves `key: "…"` structure instead of swallowing the delimiter into `[redacted]`.
 */
const KEY_VALUE_SOURCE = String.raw`(?:"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|[^\s"',;}]+)`;

/** Replace a key/value match while preserving the key, separator and a surrounding quote pair. */
function redactKeyValue(match: string, prefix: string): string {
  const value = match.slice(prefix.length);
  if (value.startsWith('"') || value.startsWith("'")) return `${prefix}${value[0]}[redacted]${value[0]}`;
  return `${prefix}[redacted]`;
}

const COOKIE_PREFIX = /^(?:set-)?cookie(["']?)\s*[:=]\s*$/i;

/**
 * Replace one cookie rule match.
 *
 * - A quoted value (JSON `"a\"b"` or a header's first `"…"` pair) keeps its quote pair; a header tail
 *   after `;` is consumed with the header match, so `Cookie: session="abc"; theme=dark` is lossy but
 *   cannot leak `theme`.
 * - A quoted JSON object key (`{"cookie":123,"next":"visible"}`) with an unquoted value stops at the
 *   JSON value boundary (`,` / `}` / `]`), preserving the following fields and wrapping the replacement
 *   in quotes so the preview stays valid JSON.
 * - An unquoted header value (`Cookie: session=abc; theme=dark`) consumes the rest of the line: there
 *   is no safe delimiter between cookie pairs (and a later quoted pair can contain `;`), so the whole
 *   header is intentionally redacted (lossy).
 */
function redactCookieValue(match: string, prefix: string): string {
  const keyQuote = COOKIE_PREFIX.exec(prefix)?.[1] ?? "";
  const value = match.slice(prefix.length);
  const first = value[0];
  if (first === '"' || first === "'") return `${prefix}${first}[redacted]${first}`;
  if (keyQuote) {
    const boundary = value.search(/[,}\]]/);
    const head = boundary === -1 ? value : value.slice(0, boundary);
    const tail = boundary === -1 ? "" : value.slice(boundary);
    // Keep trailing whitespace outside the replacement quote pair when present before the delimiter.
    const trailing = /\s*$/.exec(head)?.[0] ?? "";
    return `${prefix}${keyQuote}[redacted]${keyQuote}${trailing}${tail}`;
  }
  return `${prefix}[redacted]`;
}

const STRING_PATTERNS: ReadonlyArray<[RegExp, StringPatternReplacement]> = [
  // Private keys first: they span lines and would otherwise be partly consumed by later rules.
  [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g,
    "[redacted private key]",
  ],
  // A tool-input preview is truncated, so an END marker is often cut off — redact the rest.
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*/g, "[redacted private key]"],
  // Authorization: Bearer xxx / x-api-key: xxx / api_key=xxx. `["']?` after the key covers JSON
  // (`{"api_key":"…"}`), whose quote used to sit between the key and the `:` and defeat the rule.
  // The value is matched (and quoted structure preserved) so JSON previews stay readable.
  [
    new RegExp(`(authorization["']?\\s*[:=]\\s*)(?:[A-Za-z][A-Za-z0-9._~-]*\\s+)?(?:${KEY_VALUE_SOURCE})`, "gi"),
    redactKeyValue,
  ],
  [new RegExp(`(x-api-key["']?\\s*[:=]\\s*)${KEY_VALUE_SOURCE}`, "gi"), redactKeyValue],
  [
    new RegExp(
      `((?<![A-Za-z0-9])(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|pwd)["']?\\s*[:=]\\s*)${KEY_VALUE_SOURCE}`,
      "gi"
    ),
    redactKeyValue,
  ],
  // Env-style keys: AWS_SECRET_ACCESS_KEY=…, GITHUB_TOKEN=…, DEPLOY_KEY=… (the generic rule above
  // requires the keyword to be followed immediately by `:`/`=`, which `_` breaks).
  [
    new RegExp(
      `(\\b[A-Za-z0-9_]*(?:_KEY|_TOKEN|_COOKIE|_SECRET|_SECRET_ACCESS_KEY|_PASSWORD|_PASS|_PWD)\\s*["']?\\s*[:=]\\s*)${KEY_VALUE_SOURCE}`,
      "gi"
    ),
    redactKeyValue,
  ],
  // Cookie headers. The key-name table already masks a `cookie` FIELD, but a header line or a
  // `Set-Cookie:` echoed in a provider error is free text and had no rule at all. The replacement
  // keeps a quoted value's quote pair, stops a quoted JSON key's unquoted value at the JSON field
  // boundary (`,`/`}`/`]`), and keeps the header unquoted branch lossy for the whole line.
  // Runs before the camelCase key rule so `Set-Cookie:` is consumed as a header rather than matched
  // as a `*Cookie` key.
  [
    /(\b(?:set-)?cookie["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\\n])*"(?:\s*;[^\n]*)?|'(?:\\.|[^'\\\n])*'(?:\s*;[^\n]*)?|[^\n]+)/gi,
    redactCookieValue,
  ],
  // camelCase keys: `{"sessionToken":"…"}`, `idToken=…`, `clientSecret: …`, `apiKey: …`. The suffix
  // rules above require an `_`/`-` separator, so the OAuth/device-flow spelling reached disk while
  // the same value under `session_token` was masked.
  //
  // The prefix is OPTIONAL so a name that IS the suffix (`privateKey`) is reachable at all. The suffix
  // list is explicit rather than `Key`: that also matched `sortKey` / `cacheKey` / `publicKey`.
  // The leading lookbehind allows `_` and `-` as prefix boundaries (so `_privateKey`, `x-privateKey`,
  // `__secretKey` and `foo-signingKey` are reachable) while still rejecting an embedded identifier.
  [
    new RegExp(
      `((?<![A-Za-z0-9])(?:[A-Za-z][A-Za-z0-9_]*)?(?:${CAMEL_SECRET_SUFFIX})["']?\\s*[:=]\\s*)${KEY_VALUE_SOURCE}`,
      "g"
    ),
    redactKeyValue,
  ],
  // Lowercase concatenated compounds (`secretkey=`, `privatekey=`, `clientsecret=`): common in
  // flattened env/JSON previews without a camel boundary. Kept to credential compounds only so
  // ordinary lowercase words (`mytoken`, `mycookie`) stay readable.
  [
    new RegExp(
      `((?<![A-Za-z0-9])(?:[A-Za-z][A-Za-z0-9_]*)?(?:clientsecret|secretkey|privatekey|accesskey|signingkey|apikey)["']?\\s*[:=]\\s*)${KEY_VALUE_SOURCE}`,
      "gi"
    ),
    redactKeyValue,
  ],
  // Kebab-case compound keys (`x-private-key: …`, `foo-signing-key=…`) mirror the object-key suffix
  // table's `-` separator support; the generic rule above only names the keywords without a compound.
  // The separator is INSIDE group 1 so the replacement keeps `x-private-key: [redacted]` intact.
  [
    new RegExp(
      `((?<![A-Za-z0-9])(?:[A-Za-z][A-Za-z0-9]*-)?(?:api-key|access-key|secret-key|private-key|signing-key|access-token|refresh-token|secret-access-key)["']?\\s*[:=]\\s*)${KEY_VALUE_SOURCE}`,
      "gi"
    ),
    redactKeyValue,
  ],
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
  /(?:^|[_-])(?:api[_-]?key|access[_-]?key|private[_-]?key|signing[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|token|cookie|secret|secret[_-]access[_-]key|password|passwd|pwd)$/i;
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
 * `(?:^|[_-])` + `[_-]?` shape matches the bare, snake_case and hyphenated spellings under `/i`.
 */
const SENSITIVE_KEY_CAMEL = new RegExp(`[A-Za-z](?:${CAMEL_SECRET_SUFFIX})$`);
/** Lowercase concatenated credential keys (`secretkey`, `privatekey`, `clientsecret`, …). */
const SENSITIVE_KEY_LOWERCASE = /(?:clientsecret|secretkey|privatekey|accesskey|signingkey|apikey)$/i;

/** Mask credentials in free text. Idempotent (a redacted value no longer matches). */
export function redactSecrets(text: string): string {
  let out = text;
  for (const [pattern, replacement] of STRING_PATTERNS) {
    if (typeof replacement === "string") {
      out = out.replace(pattern, replacement);
    } else {
      out = out.replace(pattern, (match: string, ...groups: string[]) => replacement(match, ...groups));
    }
  }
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
  return (
    SENSITIVE_KEY.test(name) ||
    SENSITIVE_KEY_SUFFIX.test(name) ||
    SENSITIVE_KEY_CAMEL.test(name) ||
    SENSITIVE_KEY_LOWERCASE.test(name)
  );
}

const MAX_LOG_DATA_DEPTH = 8;
const MAX_LOG_DATA_ARRAY = 50;
const MAX_LOG_DATA_KEYS = 50;
const MAX_LOG_DATA_KEY_CHARS = 200;
const MAX_LOG_DATA_STRING = 4_000;
const MAX_LOG_DATA_CHARS = 64_000;
/**
 * Extra key-name scan after the key cap, for the `__omittedKeys` diagnostic.
 *
 * Bounded on purpose: the old `Object.entries(value).slice(...)` materialized every key/value pair
 * (and invoked every getter) before the cap applied. Here the full value walk stops at
 * {@link MAX_LOG_DATA_KEYS}; only cheap key enumeration continues, up to this many extra keys.
 */
const MAX_LOG_DATA_OMITTED_KEY_SCAN = 1_000;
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
          setLogField(out, key, redactLogValue(field, depth + 1, ancestors, budget));
        }
      }
      // `cause` is own but non-enumerable, so the property walk cannot see it — and it is the
      // underlying OS/provider failure that makes the log row diagnostic. Recursed through the same
      // budget/ancestor rules (a self-referential cause is caught by `ancestors`).
      const cause = readField(value, "cause");
      if (cause !== undefined) setLogField(out, "cause", redactLogValue(cause, depth + 1, ancestors, budget));
    }
    const isError = value instanceof Error;
    // Bounded own-key prefix walk: `for…in` does not read values/getters, and we stop the value walk
    // after MAX_LOG_DATA_KEYS. The old `Object.entries` materialized and read EVERY property first.
    let keptKeys = 0;
    let omittedKeys = 0;
    try {
      for (const rawKey in value as Record<string, unknown>) {
        if (!Object.prototype.propertyIsEnumerable.call(value, rawKey)) continue;
        if (keptKeys >= MAX_LOG_DATA_KEYS) {
          omittedKeys += 1;
          if (omittedKeys >= MAX_LOG_DATA_OMITTED_KEY_SCAN) break;
          continue;
        }
        keptKeys += 1;
        // Only an Error's own fields are duplicated by the explicit capture above; a plain object's
        // `name`/`message`/`stack` are ordinary data and must survive.
        if (isError && (rawKey === "name" || rawKey === "message" || rawKey === "stack" || rawKey === "cause")) {
          continue;
        }
        const item = readField(value, rawKey);
        // Functions cannot be serialized and an own `toJSON` FUNCTION would be invoked by the sink's
        // `JSON.stringify` after redaction. A plain string/number field merely named `toJSON` is data.
        if (typeof item === "function") continue;
        const key = safeLogKey(rawKey);
        if (isSensitiveKey(rawKey)) {
          setLogField(out, key, "[redacted]");
          continue;
        }
        const redacted = redactLogValue(item, depth + 1, ancestors, budget);
        if (redacted !== undefined) setLogField(out, key, redacted);
      }
    } catch {
      // One throwing enumerator/getter must not lose the row; already captured fields survive.
    }
    if (omittedKeys > 0) {
      setLogField(out, "__omittedKeys", omittedKeys);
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

/** Own-property write that is safe for names such as `__proto__`. */
function setLogField(out: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(out, key, { value, enumerable: true, configurable: true, writable: true });
}

/** Bound and redact an object key before it reaches the persisted JSONL line. */
function safeLogKey(key: string): string {
  return truncateText(redactSecrets(boundForRedaction(key)), MAX_LOG_DATA_KEY_CHARS);
}
