// ============================================================================
// ID Generation Utilities
// ============================================================================

/** Process-local set of ids issued by {@link generateId} (collision avoidance). */
const issuedIds = new Set<string>();

/**
 * Cap on remembered ids.
 *
 * The set exists to catch the theoretical same-millisecond collision, so it only needs the recent
 * window — not every id a long-lived server ever minted (message, job, compact and run ids all pass
 * through here). A Set preserves insertion order, so the oldest entries are evicted first.
 */
const MAX_ISSUED_IDS = 50_000;

const MAX_GENERATE_ID_ATTEMPTS = 32;

/** Monotonic fallback entropy used when Math.random() yields fewer base-36 digits than needed. */
let fallbackEntropy = 0;

/**
 * A fixed-width base-36 random token.
 *
 * `Math.random()` can return `0` (or an extremely small value), whose base-36 string is `"0"` and
 * has no fractional digits — `toString(36).slice(2, 8)` then produced an EMPTY token, collapsing
 * ids to `prefix_timestamp_`. Retry the draw, then fill the remaining width from a monotonic counter
 * prepended to the random part: the counter keeps ids distinct and the random characters that WERE
 * drawn stay visible (the old prepend-then-slice kept only the counter and dropped the random tail).
 */
function randomToken(length: number): string {
  const draw = (): string => Math.random().toString(36).slice(2);
  let token = "";
  for (let attempt = 0; attempt < 3 && token.length < length; attempt++) token += draw();
  if (token.length > length) token = token.slice(0, length);
  const missing = length - token.length;
  if (missing > 0) {
    // Width is `missing`, so the counter wraps within the digits that actually fit; padding puts
    // its low-order (changing) digits in the prefix right before the preserved random suffix.
    fallbackEntropy = (fallbackEntropy + 1) % 36 ** missing;
    token = `${fallbackEntropy.toString(36).padStart(missing, "0")}${token}`;
  }
  return token;
}

function rememberIssuedId(id: string): void {
  issuedIds.add(id);
  if (issuedIds.size <= MAX_ISSUED_IDS) return;
  let overflow = issuedIds.size - MAX_ISSUED_IDS;
  for (const oldest of issuedIds) {
    if (overflow-- <= 0) break;
    issuedIds.delete(oldest);
  }
}

export type GenerateIdOptions = {
  /**
   * Optional external uniqueness check (e.g. agent registry).
   * Combined with the process-local issued set.
   */
  exists?: (id: string) => boolean;
};

function isIdTaken(id: string, exists?: (id: string) => boolean): boolean {
  if (issuedIds.has(id)) return true;
  return exists?.(id) === true;
}

function buildId(prefix: string): string {
  const timestamp = Date.now().toString(36);
  const random = randomToken(6);
  return `${prefix}_${timestamp}_${random}`;
}

/**
 * Generate a unique ID with a prefix.
 *
 * Format: `{prefix}_{timestamp}_{random}` — base36 epoch-ms timestamp and a 6-character base36
 * random token (non-empty even if `Math.random()` returns `0`).
 *
 * Retries when the candidate collides with a previously issued id or
 * {@link GenerateIdOptions.exists}.
 *
 * @example
 * ```typescript
 * generateId("ctx");   // "ctx_m1abc123_x4y5z6"
 * generateId("log");   // "log_m1abc123_a1b2c3"
 * generateId("todo");  // "todo_m1abc123_d4e5f6"
 * generateId("subagent", { exists: (id) => manager.getAgent(id) != null });
 * ```
 */
export const generateId = (prefix: string, options?: GenerateIdOptions): string => {
  const exists = options?.exists;

  for (let attempt = 0; attempt < MAX_GENERATE_ID_ATTEMPTS; attempt++) {
    const id = buildId(prefix);
    if (isIdTaken(id, exists)) continue;
    rememberIssuedId(id);
    return id;
  }

  // Extremely unlikely: add extra entropy and accept.
  const fallback = `${buildId(prefix)}_${randomToken(8)}`;
  rememberIssuedId(fallback);
  return fallback;
};

/** Test hook — clear the process-local issued-id set and the fallback entropy counter. */
export function resetGeneratedIdsForTesting(): void {
  issuedIds.clear();
  fallbackEntropy = 0;
}

/**
 * Generate a short random ID (no prefix, no timestamp).
 *
 * Useful for items within a collection where uniqueness is local. The 6-character base36 token is
 * non-empty even when `Math.random()` returns `0`.
 *
 * @example
 * ```typescript
 * generateShortId();  // "x4y5z6"
 * ```
 */
export const generateShortId = (): string => {
  return randomToken(6);
};

/**
 * A process/module-scoped identity token (`<timestamp36>-<random>`), used by sidecars, temp files,
 * cache suffixes and log-rotation segments that must be unique across concurrent processes. It
 * replaces ad-hoc `Date.now()` + `Math.random().toString(36).slice(...)` compositions, which could
 * also yield an empty tail when `Math.random()` returned 0. Composing it from the shared
 * `randomToken` keeps one implementation and the same zero-random guarantee as the id generators
 * above.
 *
 * @example generateInstanceToken(); // "m1abc123-x4y5z6a1b2"
 */
export const generateInstanceToken = (): string => {
  return `${Date.now().toString(36)}-${randomToken(10)}`;
};

/**
 * Create a counter-based ID generator for sequential IDs.
 *
 * Useful when ordering matters (e.g., log entries within the same millisecond). Each generator
 * draws one random `processToken` when created so two writers (CLI + ACP) appending to one
 * workspace log in the same millisecond cannot mint the same id.
 *
 * Format: `{prefix}_{timestamp}_{seq}_{processToken}`
 * - `timestamp`: base36 epoch milliseconds
 * - `seq`: 4-character zero-padded base36 counter (per generator)
 * - `processToken`: 6-character base36 token drawn once per generator instance
 *
 * @example
 * ```typescript
 * const generateLogId = createSequentialIdGenerator("log");
 * generateLogId();  // "log_m1abc123_0000_x4y5z6"
 * generateLogId();  // "log_m1abc123_0001_x4y5z6"
 * ```
 */
export const createSequentialIdGenerator = (prefix: string): (() => string) => {
  let counter = 0;
  // Per-generator entropy (one token per module-instance generator, not shared process state):
  // CLI + ACP can append to the same workspace log in the same millisecond with the same counter,
  // and without it both wrote duplicate `LogEntry.id`s. Kept in the id suffix so ordering by the
  // timestamp + counter prefix still works.
  const processToken = randomToken(6);
  return () => {
    const timestamp = Date.now().toString(36);
    const seq = (counter++).toString(36).padStart(4, "0");
    return `${prefix}_${timestamp}_${seq}_${processToken}`;
  };
};
