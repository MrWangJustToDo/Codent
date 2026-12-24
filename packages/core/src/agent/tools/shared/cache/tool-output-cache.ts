/**
 * Tool Output Cache — saves large tool results to disk and returns a preview.
 *
 * When a tool result exceeds the cache threshold, the full output is written
 * to `.agents/cache/tool-output/{id}-<writer-token>.txt` and a preview (head + tail) is returned
 * to the LLM with instructions to use `read_file` for the full content.
 *
 * ## Two cleanup paths (they are complements, not alternatives)
 *
 * 1. **Compaction — reference-based, deferred.** When the conversation is
 *    compacted (auto or reactive), messages outside the kept window stop being
 *    sent to the model, so their spills become *candidates*. Being shadowed is
 *    not the same as being expired, though: compaction only APPENDS a summary to
 *    the UI channel, so the transcript still holds the original message and its
 *    `cachedOutputPath`, and a later turn can still `read_file` that path (or
 *    recover it through `session_search`). Deleting a fresh file on that signal
 *    silently broke a subagent report mid-session: the parent read the file
 *    before compaction and, eleven minutes later, got `No such file or
 *    directory` — with nothing in the log to say the evidence had been collected.
 *    So this pass is bounded by {@link TOOL_OUTPUT_ORPHAN_GRACE_MS}: a candidate
 *    younger than the grace period survives, because "no live turn can still be
 *    reading it" cannot be proven for a file the current session just wrote.
 *    It also only *can* fire for sessions that compact, and only for files that
 *    session's wire referenced — a file no session references is never in its
 *    candidate set. A referenced path must also live under
 *    {@link TOOL_OUTPUT_CACHE_DIR}: the collection key is the `cachedOutputPath`
 *    FIELD, which background job results use for their durable log, so
 *    containment — not the field name — decides what this pass may delete.
 * 2. **Age-based — unconditional backstop.** `sweepWorkspaceCaches()` deletes any
 *    cache file older than {@link TOOL_OUTPUT_MAX_AGE_MS}, regardless of
 *    references. Without it, every session that never compacted (and every file
 *    no session ever referenced) leaks forever: the reference-based path has no
 *    global scan. It runs lazily on the first cache write of a process, and it is
 *    the *same* sweep (same table, same walker, same once-per-root guard) that
 *    expires background-job logs and records — see `workspace-cache.ts`.
 *
 * Both are non-fatal by contract: a failed delete never fails the tool call.
 */

import { toPosixPath } from "../../../../utils/posix-path.js";
import { AGENT_CACHE_DIR } from "../../../../utils/workspace-paths.js";
import { truncateToolOutput } from "../output-limits.js";

import {
  resetWorkspaceCacheSweeps,
  sweepWorkspaceCache,
  sweepWorkspaceCaches,
  TOOL_OUTPUT_CACHE_DIR,
  TOOL_OUTPUT_MAX_AGE_MS,
  TOOL_OUTPUT_ORPHAN_GRACE_MS,
} from "./workspace-cache.js";

import type { StaleSweepOptions } from "./stale-sweep.js";
import type { ResolvedCoreEnv } from "../../../../env";
import type { ModelMessage } from "@tanstack/ai";

// The retention numbers and the directories are defined once, in the workspace-cache table; these
// re-exports keep the spill module the import surface the dev/validate scripts already use.
export { TOOL_OUTPUT_CACHE_DIR, TOOL_OUTPUT_MAX_AGE_MS, TOOL_OUTPUT_ORPHAN_GRACE_MS };

/**
 * Only `.txt` entries are swept. Background job logs live in a sibling directory
 * and use `.log`, so a future merge of the two directories cannot let this sweep
 * eat a live job log.
 */
const CACHE_ENTRY_SUFFIX = ".txt";

/** Content length threshold to trigger disk caching (~2.5k tokens) */
export const CACHE_THRESHOLD = 10000;

/**
 * Per-process suffix for spill file names.
 *
 * The name used to be `<toolCallId>` alone. Provider tool ids are scoped to a REQUEST (`call_0` is
 * the common shape), so two sessions could write the same file — the later one silently overwrote
 * the earlier one's spill, and `cleanupOrphanedToolCache` could then delete a file another session
 * still referenced through its `cachedOutputPath`. The id stays in the name (readable, and it is the
 * key the reference collector matches), the suffix only makes the write unique. A re-run of the same
 * call leaves the previous file to the age sweep instead of clobbering it.
 */
let cacheFileSeq = 0;
// `Date.now()` alone is not process-unique: a server and a CLI started in the same millisecond
// produced the same token, so the collision this suffix exists to prevent came back across
// processes (provider ids are request-scoped, e.g. `call_0-stdout`). A random tail keeps this
// environment-agnostic (the same module runs in browser hosts, where `process` may not exist)
// while making the name unique per writer; the id prefix stays the readable join key.
const cacheProcessToken = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;

/**
 * Sanitize a caller-supplied id before embedding it in a spill filename.
 *
 * Provider ids can contain `/`, `\`, `..` or other characters that would turn the spill path into
 * a traversal or a path separator once joined under `.agents/cache/tool-output/`. Keep the
 * readable alphabet (letters, digits, `.`, `_`, `-`), collapse `..` runs, and map everything else
 * to `_`. The unique suffix is still appended by {@link uniqueCacheEntryName}.
 */
function sanitizeCacheEntryId(id: string): string {
  const sanitized = id
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/\.{2,}/g, "_")
    .replace(/^\.+/, "_");
  return sanitized.length > 0 ? sanitized : "output";
}

function uniqueCacheEntryName(id: string): string {
  cacheFileSeq += 1;
  return `${sanitizeCacheEntryId(id)}-${cacheProcessToken}${cacheFileSeq.toString(36)}`;
}

/** Number of lines to show from the start of the output */
const DEFAULT_HEAD_LINES = 200;

/** Number of lines to show from the end of the output */
const DEFAULT_TAIL_LINES = 50;

/** Number of chars to show from the start when content has few (but very long) lines */
const DEFAULT_HEAD_CHARS = 5000;

/** Number of chars to show from the end when content has few (but very long) lines */
const DEFAULT_TAIL_CHARS = 2000;

// ============================================================================
// Public API
// ============================================================================

/**
 * Write full tool output to disk and return the cache file path.
 *
 * Sweeps before writing so the stale-file pass cannot observe its own output
 * (a freshly written file is never a candidate anyway — the filter is age-based).
 */
export async function cacheToolOutput(env: ResolvedCoreEnv, content: string, id: string): Promise<string> {
  // One trigger for every workspace cache (spills, job logs, job records): the guards make the
  // other two kinds free, and a trigger that only knows its own cache is how the rules drifted.
  await sweepWorkspaceCaches(env);
  const filePath = `${TOOL_OUTPUT_CACHE_DIR}/${uniqueCacheEntryName(id)}${CACHE_ENTRY_SUFFIX}`;
  await env.fs.writeFile(filePath, content);
  return filePath;
}

/**
 * The line telling the model where the rest of the output is, and whether it is all of it.
 */
function noteLine(
  cachedPath: string,
  totalLines: number,
  chars: number,
  truncated: boolean,
  pageOnly: boolean
): string {
  const size = `${totalLines} lines, ${chars} chars`;
  if (truncated) {
    return `Output saved to: ${cachedPath} (${size} — this run kept only its tail, so earlier output is gone)`;
  }
  return pageOnly
    ? `Output for this page saved to: ${cachedPath} (${size})`
    : `Full output saved to: ${cachedPath} (${size})`;
}

/** The cache directory as a regex fragment (escaped once). */
const CACHE_DIR_PATTERN = AGENT_CACHE_DIR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The hint lines this module WRITES, for the layer that hides them from the user.
 *
 * One definition: `buildCachedPreview` produces these strings and the display formatter strips
 * them, and when each kept its own copy a reworded note leaked `Full output saved to: …` into the
 * transcript while the stripper's regex still matched the old wording.
 */
const CACHE_HINT_PATTERNS: readonly RegExp[] = [
  new RegExp(`^(?:Full output|Output|Output for this page) saved to:\\s*${CACHE_DIR_PATTERN}/`),
  new RegExp(`^Use read_file with path="${CACHE_DIR_PATTERN}/`),
  /^\.\.\.\s*\(\d+\s+lines?\s+omitted\)\s*\.\.\.$/,
  /^\.\.\.\s*\(\d+\s+chars?\s+omitted\)\s*\.\.\.$/,
];

/** Whether a line is a model-directed cache hint (see {@link buildCachedPreview}). */
export function isToolOutputCacheHint(line: string): boolean {
  return CACHE_HINT_PATTERNS.some((pattern) => pattern.test(line));
}

/**
 * Build a preview string from large content with a reference to the cached file.
 */
export function buildCachedPreview(
  content: string,
  cachedPath: string,
  /**
   * `truncated` says the CALLER's content is already a bounded view (the command's own accumulator kept
   * only a tail, which is all a cancelled or timed-out run can offer) — so the note must not promise a
   * full copy the file does not hold.
   */
  opts?: { headLines?: number; tailLines?: number; truncated?: boolean; pageOnly?: boolean }
): string {
  const headLines = opts?.headLines ?? DEFAULT_HEAD_LINES;
  const tailLines = opts?.tailLines ?? DEFAULT_TAIL_LINES;

  const lines = content.split("\n");
  const totalLines = lines.length;

  // Not large enough to benefit from truncation
  if (content.length <= CACHE_THRESHOLD) {
    return content;
  }

  // Line-based truncation — show first N and last N lines. The joined blocks still obey the
  // same head/tail CHARACTER budget as the char branch below: 200 lines that each hold a
  // multi-hundred-KB payload (minified code, huge JSON rows) would otherwise produce a preview
  // larger than the char branch's fixed 5k + 2k window.
  if (totalLines > headLines + tailLines) {
    const headSource = lines.slice(0, headLines).join("\n");
    const tailSource = tailLines > 0 ? lines.slice(-tailLines).join("\n") : "";
    const head = headSource.length > DEFAULT_HEAD_CHARS ? headSource.slice(0, DEFAULT_HEAD_CHARS) : headSource;
    const tail =
      tailSource.length > DEFAULT_TAIL_CHARS ? tailSource.slice(tailSource.length - DEFAULT_TAIL_CHARS) : tailSource;
    const omitted = totalLines - headLines - tailLines;

    return [
      head,
      "",
      `... (${omitted} lines omitted) ...`,
      "",
      tail,
      "",
      noteLine(cachedPath, totalLines, content.length, opts?.truncated === true, opts?.pageOnly === true),
      `Use read_file with path="${cachedPath}" and offset/limit to read specific sections.`,
    ].join("\n");
  }

  // Char-based truncation — for content with few lines but very long lines
  // (e.g., a single 2MB minified JSON line). Show a FIXED-SIZE head + tail by
  // char count. Previously this took content.length / 2 as the head, which for
  // multi-MB single-line content produced a multi-hundred-KB "preview" that
  // defeated the purpose of caching. A fixed small preview keeps the tool
  // result compact regardless of the original size.
  const head = content.slice(0, DEFAULT_HEAD_CHARS);
  const tail = content.slice(Math.max(DEFAULT_HEAD_CHARS, content.length - DEFAULT_TAIL_CHARS));
  const omitted = content.length - DEFAULT_HEAD_CHARS - DEFAULT_TAIL_CHARS;
  const note = noteLine(cachedPath, totalLines, content.length, opts?.truncated === true, opts?.pageOnly === true);

  if (omitted > 0) {
    return [
      head,
      "",
      `... (${omitted} chars omitted) ...`,
      "",
      tail,
      "",
      note,
      `Use read_file with path="${cachedPath}" and offset/limit to read specific sections.`,
    ].join("\n");
  }

  // Content fits in head+tail with no omission — still show cache hint
  return [
    content,
    "",
    note,
    `Use read_file with path="${cachedPath}" and offset/limit to read specific sections.`,
  ].join("\n");
}

/**
 * Check if content should be cached to disk.
 */
export function shouldCache(content: string): boolean {
  return content.length > CACHE_THRESHOLD;
}

/**
 * Cache content if it exceeds the threshold, returning either the original
 * content or a preview with cache path. Also returns the cache path if cached.
 *
 * ⚠️ `content` is written to disk VERBATIM. Pass the untruncated text: a caller that cuts first
 * (`truncateToolOutput`) hands the model a preview whose "Full output saved to …" points at a file
 * that stops at the same place. When the caller's own text is already a bounded view (a cancelled
 * command's accumulator tail), say so with `truncated: true` so the note stops promising a full
 * copy; when only a page is written (grep/glob/session-read), pass `pageOnly: true`.
 *
 * **The size ceiling is this function's, not the caller's.** A caller with an unbounded body
 * (`webfetch`, `run_command`) passes `maxContentChars`, and a result with no cached file is cut to
 * that budget (plus the short `truncateToolOutput` marker) — including when the spill FAILS, which
 * is the one path where the content used to come back whole (`fromEnd` for output whose tail is
 * the useful part). That keeps "the cache is a display optimization" from also meaning "and the
 * size limit disappears".
 */
export async function maybeCacheOutput(
  env: ResolvedCoreEnv,
  content: string,
  id: string,
  opts?: {
    headLines?: number;
    tailLines?: number;
    truncated?: boolean;
    pageOnly?: boolean;
    /**
     * Ceiling on the returned `content`. Applied ONLY when there is no cached file (the spill was
     * skipped or failed): a successful spill returns a preview built by `buildCachedPreview`, whose
     * size is already bounded and whose note points at the full text.
     */
    maxContentChars?: number;
    /** Keep the TAIL when `maxContentChars` cuts (command output: errors live at the end). */
    fromEnd?: boolean;
    /**
     * Re-throw a failed spill instead of degrading to the uncached content.
     *
     * Only `task` sets this, and only because its summary is advertised downstream as "full output at
     * `<path>`" — the caller has to decide whether to advertise a path at all. `buildTaskOutput` still
     * CATCHES that throw and degrades to the full text plus a "cache unavailable" note, so a write
     * failure never discards a report the child already produced; it just means there is no path.
     * Every other tool keeps the default — a cache is a display optimization, not part of the result
     * contract, and losing a successful grep/tree/command result to it is worse.
     */
    failClosed?: boolean;
  }
): Promise<{ content: string; cachedOutputPath: string | null; truncated: boolean }> {
  if (!shouldCache(content)) {
    return { ...boundUncached(content, opts), cachedOutputPath: null };
  }

  // The cache is a display optimization, never part of a tool's result contract. A read-only
  // workspace, a sandbox that refuses `.agents/cache`, or a remote fs error used to reject the
  // whole call: a cancelled `run_command` lost its partial output, and grep/tree reported a tool
  // error for content they had already produced. Degrade to the uncached result instead.
  let cachedPath: string;
  try {
    cachedPath = await cacheToolOutput(env, content, id);
  } catch (error) {
    if (opts?.failClosed) throw error;
    return { ...boundUncached(content, opts), cachedOutputPath: null };
  }
  const preview = buildCachedPreview(content, cachedPath, opts);
  return { content: preview, cachedOutputPath: cachedPath, truncated: true };
}

/**
 * The size ceiling for content that has no cached copy to point at.
 *
 * `truncateToolOutput` (not a bare slice) so the model is told the result was cut and by how much;
 * `fromEnd` keeps the tail, which is where a command's failure lives.
 */
function boundUncached(
  content: string,
  opts?: { maxContentChars?: number; fromEnd?: boolean }
): { content: string; truncated: boolean } {
  const max = opts?.maxContentChars;
  if (max === undefined || content.length <= max) return { content, truncated: false };
  return { content: truncateToolOutput(content, max, opts?.fromEnd === true).text, truncated: true };
}

/**
 * Normalize a referenced path to a canonical relative POSIX path, or `null` when it is absolute or
 * escapes its starting point via `..`. Used as the containment gate for reference-based cleanup.
 */
function normalizeCacheReferencePath(input: string): string | null {
  const posix = toPosixPath(input);
  if (posix.startsWith("/") || /^[A-Za-z]:\//.test(posix)) return null;
  const out: string[] = [];
  for (const segment of posix.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return out.length > 0 ? out.join("/") : null;
}

/**
 * Canonicalize a reference to a collectable tool-output spill path, or `null` when it is outside
 * the cache directory.
 *
 * A reference is collectable only when it points INSIDE the tool-output cache. The walker matches
 * on the field NAME (`cachedOutputPath`), and background command results use that same field for
 * their durable job log (`.agents/cache/command-jobs/<id>.log`); matching the name alone deleted a
 * finished job's log. A plain prefix/suffix test (`startsWith(".agents/cache/tool-output/")` +
 * `.txt`) also accepted `.agents/cache/tool-output/../../x.txt`: the string passed both checks
 * while the filesystem resolved it to `.agents/cache/x.txt` (or worse, a workspace file) and
 * deleted it. Containment is decided AFTER segment normalization, and only direct entries of the
 * cache directory qualify; the suffix check mirrors `toolOutputSweeper`, so both cleanup paths
 * agree on what is collectable.
 */
function normalizeToolOutputCachePath(path: string): string | null {
  const normalized = normalizeCacheReferencePath(path);
  if (!normalized) return null;
  const prefix = `${TOOL_OUTPUT_CACHE_DIR}/`;
  if (!normalized.startsWith(prefix) || !normalized.endsWith(CACHE_ENTRY_SUFFIX)) return null;
  const entry = normalized.slice(prefix.length);
  if (entry.length === 0 || entry.includes("/")) return null;
  return normalized;
}

/**
 * Walk a tool message's `content` for every spill path it references.
 *
 * A model tool message's `content` is a JSON **string** or an array of **text** parts
 * (`{ type: "text", content: "<json>" }`) — it is not a UI `tool-result` part. The previous
 * reader looked for `part.type === "tool-result"` (a UI-only shape) and skipped strings, so the
 * reference collector deleted nothing on the real wire. This walks every shape and recurses into
 * a part's `content` (and a tool-result part's `content` for callers that pass UI parts).
 *
 * It collects ALL references, not the first: a command writes stdout and stderr to separate files,
 * and returning the first one left the other uncollectable until the age sweep.
 */
function collectCachedPathsFromValue(value: unknown, paths: Set<string>, depth = 0): void {
  if (depth > 4) return;
  if (typeof value === "string") {
    try {
      collectCachedPathsFromValue(JSON.parse(value), paths, depth + 1);
    } catch {
      // Not JSON — a plain-text preview carries no reference this walker can trust.
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectCachedPathsFromValue(item, paths, depth + 1);
    return;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const path = record.cachedOutputPath;
    if (typeof path === "string" && path.length > 0) paths.add(path);
    // A command caches stdout and stderr separately; `cachedOutputPath` names only one of them.
    const many = record.cachedOutputPaths;
    if (Array.isArray(many)) {
      for (const entry of many) {
        if (typeof entry === "string" && entry.length > 0) paths.add(entry);
      }
    }
    // Content parts keep their payload under `content`; recurse so `{type:"text", content}` and
    // a UI `tool-result` part are both covered.
    if (record.content !== undefined && record.content !== value) {
      collectCachedPathsFromValue(record.content, paths, depth + 1);
    }
  }
}

/**
 * Scan orphaned messages (those before compactIndex) for cached tool output
 * file paths and delete them from disk.
 *
 * A path is collected only when the file is at least {@link TOOL_OUTPUT_ORPHAN_GRACE_MS} old:
 * "shadowed from the wire" is not proof that nothing can read it (see the module header). Callers
 * that are asserting the reference walk itself — the cache validator — pass `minAgeMs: 0`.
 */
export async function cleanupOrphanedToolCache(
  env: ResolvedCoreEnv,
  messages: ModelMessage[],
  compactIndex: number,
  options?: { minAgeMs?: number }
): Promise<void> {
  if (compactIndex <= 0 || messages.length === 0) return;

  const minAgeMs = options?.minAgeMs ?? TOOL_OUTPUT_ORPHAN_GRACE_MS;
  const pathsToDelete = new Set<string>();

  const collectPaths = (msg: ModelMessage, target: Set<string>): void => {
    if (msg.role !== "tool") return;
    // `msg.content` is a JSON string or an array of text parts on the model wire; the walker
    // handles both (and a UI tool-result part, for callers that pass those).
    const found = new Set<string>();
    collectCachedPathsFromValue(msg.content, found);
    // Only cache-owned files: the field name is shared with background job logs.
    for (const path of found) {
      const normalized = normalizeToolOutputCachePath(path);
      if (normalized) target.add(normalized);
    }
  };

  for (let i = 0; i < Math.min(compactIndex, messages.length); i++) {
    collectPaths(messages[i], pathsToDelete);
  }

  // A path can be referenced by BOTH a summarized-away message and a still-retained one (e.g. the
  // same tool-output spill path repeated in a kept result). Never delete a file the kept window
  // still points at.
  if (pathsToDelete.size > 0) {
    const retainedPaths = new Set<string>();
    for (let i = Math.max(0, compactIndex); i < messages.length; i++) {
      collectPaths(messages[i], retainedPaths);
    }
    for (const path of retainedPaths) pathsToDelete.delete(path);
  }

  if (pathsToDelete.size === 0) return;

  const fs = env.fs;
  const now = Date.now();
  const deletions = Array.from(pathsToDelete).map(async (filePath) => {
    try {
      if (!(await fs.exists(filePath))) return;
      // Keep evidence the current session may still be reading. A missing/unreadable mtime is
      // treated as "too young" (fail closed: under-delete, never lose a file we cannot age).
      // `minAgeMs: 0` means "no grace" — compared as a plain `<` it would ALSO skip a file whose
      // mtime is a fraction of a millisecond ahead of `Date.now()` (fresh writes round both ways),
      // which made the no-grace test path depend on clock timing.
      const stat = await fs.stat(filePath);
      const ageMs = now - stat.mtime.getTime();
      if (!Number.isFinite(ageMs)) return;
      if (minAgeMs > 0 && ageMs < minAgeMs) return;
      await fs.remove(filePath);
    } catch {
      // Non-fatal — stale cache files are harmless
    }
  });

  await Promise.all(deletions);
}

// ============================================================================
// Stale sweep
// ============================================================================

/**
 * Delete spike files older than {@link TOOL_OUTPUT_MAX_AGE_MS} (one kind of the shared workspace
 * sweep). Production triggers call {@link sweepWorkspaceCaches}; this targeted form exists for
 * tests and for a caller that owns only this cache.
 */
export function sweepStaleToolOutput(env: ResolvedCoreEnv, options?: StaleSweepOptions): Promise<number> {
  return sweepWorkspaceCache(env, "toolOutput", options);
}

/** Test-only escape hatch for the once-per-process guard. */
export function resetToolOutputSweepForTesting(): void {
  resetWorkspaceCacheSweeps("toolOutput");
}
