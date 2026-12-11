import { isInterruptedToolOutput } from "../../../runtime-types/tool-truncation.js";
import { compareCodeUnits } from "../../../utils/code-unit-order.js";
import { parseToolInput } from "../../../utils/parse-tool-arguments.js";
import { toPosixPath } from "../../../utils/posix-path.js";
import { safe } from "../../../utils/safe-call.js";
import { truncateText } from "../../../utils/text-truncation.js";
import { BUILTIN_TOOL_NAMES, isBuiltinToolName } from "../catalog/tool-names.js";

import { getBuiltinToolPresentation } from "./builtin.js";
import { formatDuration } from "./format/duration.js";
import { DURATION_THRESHOLD_MS, getDurationMs } from "./format/inline-summary.js";
import { keepsCompactRow } from "./row-rules.js";
import { getUiToolState, isCancelledToolCall } from "./state.js";

import type { ToolDisplayPayload, ToolPresentation } from "./types.js";
import type { ToolCallPart } from "@tanstack/ai";

/** Count buckets for Cursor-style turn activity lines. */
export type ToolActivityCounts = {
  reads: number;
  edits: number;
  searches: number;
  commands: number;
  tasks: number;
  other: number;
  /** Calls that never ran because the response was cut off — neither work nor a tool fault. */
  interrupted: number;
  errors: number;
};

export type ToolActivityBucket = keyof ToolActivityCounts;

const BUCKET_ORDER: ToolActivityBucket[] = [
  "reads",
  "edits",
  "searches",
  "commands",
  "tasks",
  "other",
  "interrupted",
  "errors",
];

const BUCKET_LABEL: Record<ToolActivityBucket, { one: string; many: string }> = {
  reads: { one: "read", many: "reads" },
  edits: { one: "edit", many: "edits" },
  searches: { one: "search", many: "searches" },
  commands: { one: "command", many: "commands" },
  tasks: { one: "task", many: "tasks" },
  other: { one: "other", many: "other" },
  interrupted: { one: "interrupted call", many: "interrupted calls" },
  errors: { one: "error", many: "errors" },
};

/**
 * Whether a tool call must stay as a real row in compact mode.
 * Covers lifecycle states (executing / incomplete / denied / approval) and
 * completed rows that own their compact presentation (structured results, curated
 * `toUI` lines — see {@link keepsCompactRow}). Errored tool rows may fold into an
 * activity summary (counted as errors); other completed tools may fold into one too.
 */
export function shouldKeepToolRow(
  part: ToolCallPart,
  resolve: (name: string) => ToolPresentation | undefined = getBuiltinToolPresentation,
  canRenderWithBuiltin: (name: string) => boolean = isBuiltinToolName
): boolean {
  const ui = getUiToolState(part);
  if (
    ui === "approval-requested" ||
    ui === "output-denied" ||
    ui === "input-streaming" ||
    ui === "input-available" ||
    ui === "approval-responded"
  ) {
    return true;
  }

  // A host-rendered body owns its row only when the tool is not one of ours. An extension tool's
  // `text` is its whole result (and a remote host's descriptor carries `hasText`, not the function,
  // so the name is the only signal there); a built-in's body is what full display is for, and
  // compact folds it like any other output (see `keepsCompactRow`).
  if ((part as { display?: ToolDisplayPayload }).display?.text && !canRenderWithBuiltin(part.name)) return true;

  // Abort / Esc mid-tool: no output yet — never fold away.
  if (part.output === undefined) return true;

  // Completed rows that own their compact representation stay visible; errored
  // rows still fold as an error count (the render layer hides them in compact).
  if (ui === "output-available" && keepsCompactRow(part.name, resolve, canRenderWithBuiltin)) return true;

  return false;
}

/** Successfully completed tools of any kind may fold into an activity summary. */
export function shouldFoldToolRow(
  part: ToolCallPart,
  resolve: (name: string) => ToolPresentation | undefined = getBuiltinToolPresentation,
  canRenderWithBuiltin: (name: string) => boolean = isBuiltinToolName
): boolean {
  return !shouldKeepToolRow(part, resolve, canRenderWithBuiltin);
}

/** Errored tool rows fold into the activity summary as an error count. */
export function isErrorToolRow(part: ToolCallPart): boolean {
  // A cancelled call is not a failure: its output carries `success: false`
  // (`run_command`'s own catch) or `success: true` + `aborted` (`task`), and the row is
  // rendered with the neutral cancel marker. Counting it as an error made the compact
  // summary report failures the user never saw.
  if (isCancelledToolCall(part)) return false;
  // A truncated call is not a tool failure either: the upstream response was cut off, and counting
  // 143 of them as tool errors in the compact summary reports a fault the tools never had.
  if (isInterruptedToolOutput(part.output)) return false;
  return getUiToolState(part) === "output-error";
}

export function emptyToolActivityCounts(): ToolActivityCounts {
  return { reads: 0, edits: 0, searches: 0, commands: 0, tasks: 0, other: 0, interrupted: 0, errors: 0 };
}

/**
 * Map a tool name to a summary bucket: display metadata registered by the tool
 * (extensions / custom tools) wins over the built-in table, then `"other"`.
 *
 * `"other"` here is a DISPLAY default, not a safety answer. Plan mode reads the raw declaration and
 * treats an absent category as workspace-editing (fail closed), so the two deliberately disagree for
 * an undeclared tool — do not "fix" this by sharing one resolver.
 */
export function getToolActivityBucket(
  toolName: string,
  resolve: (name: string) => ToolPresentation | undefined = getBuiltinToolPresentation
): ToolActivityBucket {
  return resolve(toolName)?.category ?? "other";
}

/** Count tool-call parts into activity buckets (dedupe by tool call id). Errored calls count as errors only — not double-counted in their own bucket. */
export function countToolActivity(
  parts: Iterable<ToolCallPart>,
  resolve: (name: string) => ToolPresentation | undefined = getBuiltinToolPresentation
): ToolActivityCounts {
  const counts = emptyToolActivityCounts();
  const seen = new Set<string>();

  for (const part of parts) {
    const id = part.id ?? `${part.name}:${JSON.stringify(part.arguments ?? "")}`;
    if (seen.has(id)) continue;
    seen.add(id);
    // A call the upstream cut off never ran: counting it in its own bucket reported work that did
    // not happen ("35 commands, 31 reads" for one placeholder response).
    if (isInterruptedToolOutput(part.output)) {
      counts.interrupted += 1;
      continue;
    }
    if (isErrorToolRow(part)) {
      counts.errors += 1;
      continue;
    }
    counts[getToolActivityBucket(part.name, resolve)] += 1;
  }

  return counts;
}

/**
 * Per-name counts for tools without a bucket of their own (`other`) — extension
 * tools, structured tools. Lets a folded run name the tools it swallowed instead
 * of printing an opaque `N other`. Deduped by tool-call id, errored calls skipped.
 */
export function collectOtherToolNames(
  parts: Iterable<ToolCallPart>,
  resolve: (name: string) => ToolPresentation | undefined = getBuiltinToolPresentation
): Array<{ name: string; count: number }> {
  const seen = new Set<string>();
  const counts = new Map<string, number>();

  for (const part of parts) {
    const id = part.id ?? `${part.name}:${JSON.stringify(part.arguments ?? "")}`;
    if (seen.has(id)) continue;
    seen.add(id);
    // A call that never ran is counted in its own bucket, never named as a tool the turn used.
    if (isInterruptedToolOutput(part.output)) continue;
    if (isErrorToolRow(part)) continue;
    if (getToolActivityBucket(part.name, resolve) !== "other") continue;
    counts.set(part.name, (counts.get(part.name) ?? 0) + 1);
  }

  return Array.from(counts, ([name, count]) => ({ name, count })).sort(
    // Code-unit order, matching the tool-schema / prompt-section ordering: `localeCompare` depends on
    // ICU data, so the same transcript could list `ext_echo` before `my_tool` in one locale and after
    // it in another.
    (a, b) => b.count - a.count || compareCodeUnits(a.name, b.name)
  );
}

/** Max distinct tool names listed for the `other` bucket before `+N`. */
const OTHER_NAME_LIMIT = 2;

/** `2 ext_echo, my_tool, +1` — tool names instead of an opaque `N other`. */
function formatOtherToolNames(names: ReadonlyArray<{ name: string; count: number }>): string {
  const shown = names.slice(0, OTHER_NAME_LIMIT).map(({ name, count }) => {
    const label = shortenLabel(name, 24);
    return count > 1 ? `${label} ×${count}` : label;
  });
  const extra = names.length - shown.length;
  return extra > 0 ? `${shown.join(", ")}, +${extra}` : shown.join(", ");
}

/** Format counts as `3 reads, 2 edits`. Returns null when there is nothing to show. */
export function formatToolActivitySummary(
  counts: ToolActivityCounts,
  otherNames?: ReadonlyArray<{ name: string; count: number }>
): string | null {
  const segments: string[] = [];
  for (const bucket of BUCKET_ORDER) {
    const n = counts[bucket];
    if (n <= 0) continue;
    if (bucket === "other" && otherNames && otherNames.length > 0) {
      segments.push(formatOtherToolNames(otherNames));
      continue;
    }
    const label = n === 1 ? BUCKET_LABEL[bucket].one : BUCKET_LABEL[bucket].many;
    segments.push(`${n} ${label}`);
  }
  return segments.length > 0 ? segments.join(", ") : null;
}

function basenameLabel(path: string): string {
  const trimmed = path.replace(/\/+$/, "");
  const slash = trimmed.lastIndexOf("/");
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

function shortenLabel(raw: string, max = 28): string {
  const text = raw.trim();
  if (!text) return "";
  return truncateText(text, max);
}

/** Quality tiers for activity labels (lower = more specific / useful). */
const TIER_CURATED = -1;
const TIER_FILE = 0;
const TIER_SEARCH = 1;
const TIER_DIR = 2;
const TIER_OTHER = 3;

export type ActivityLabel = { text: string; tier: number };

/** Guess whether a path basename looks like a file (has a dotted extension). */
function looksLikeFile(basename: string): boolean {
  const idx = basename.lastIndexOf(".");
  return idx > 0 && idx < basename.length - 1;
}

/**
 * Extract a short path / pattern / query label from a tool call for activity lines,
 * ranked by usefulness: file basename > search pattern/query > directory basename.
 */
export function extractActivityLabelInfo(
  part: ToolCallPart,
  resolve: (name: string) => ToolPresentation | undefined = getBuiltinToolPresentation
): ActivityLabel | null {
  const input = parseToolInput(part);
  if (!input || typeof input !== "object") return null;
  const obj = input as Record<string, unknown>;

  // A label declared by the tool itself wins; a host rendering another process's session
  // has no descriptor functions, so it reads the label the owner already rendered.
  const payloadLabel = (part as { display?: ToolDisplayPayload }).display?.label;
  if (payloadLabel) return { text: shortenLabel(payloadLabel), tier: TIER_CURATED };
  // `resolve` and the extension-supplied `label` are both third-party code: a throw here used to
  // take the whole compact activity row down (not a single line), because this runs over every
  // folded row while `compute-display` wraps the same calls in `safe()`. Same helper now.
  const curated = safe(() => resolve(part.name)?.label);
  if (curated) {
    const text = safe(() => curated(input));
    if (text) return { text: shortenLabel(text), tier: TIER_CURATED };
  }

  // File path basenames are the most specific labels.
  if (typeof obj.path === "string" && obj.path) {
    const base = basenameLabel(obj.path);
    if (base && looksLikeFile(base)) {
      return { text: shortenLabel(base), tier: TIER_FILE };
    }
  }
  // Search terms beat directory basenames (a grep in `src` is about its pattern).
  if (typeof obj.pattern === "string" && obj.pattern) {
    return { text: shortenLabel(JSON.stringify(obj.pattern)), tier: TIER_SEARCH };
  }
  if (typeof obj.query === "string" && obj.query) {
    return { text: shortenLabel(JSON.stringify(obj.query)), tier: TIER_SEARCH };
  }
  // Directory basenames are least specific.
  if (typeof obj.path === "string" && obj.path) {
    const base = basenameLabel(obj.path);
    if (base) return { text: shortenLabel(base), tier: TIER_DIR };
  }
  if (typeof obj.url === "string" && obj.url) {
    try {
      return { text: shortenLabel(new URL(obj.url).hostname || obj.url), tier: TIER_OTHER };
    } catch {
      return { text: shortenLabel(obj.url), tier: TIER_OTHER };
    }
  }
  if (typeof obj.name === "string" && obj.name) {
    return { text: shortenLabel(obj.name), tier: TIER_OTHER };
  }
  return null;
}

/** Extract a short path / pattern / query label from a tool call for activity lines. */
export function extractActivityLabel(
  part: ToolCallPart,
  resolve: (name: string) => ToolPresentation | undefined = getBuiltinToolPresentation
): string | null {
  return extractActivityLabelInfo(part, resolve)?.text ?? null;
}

/**
 * Path-aware activity line for compact mode, e.g.
 * `Explored 3 files · a.ts, b.ts, +1 · 1.2s` or `2 reads, 1 error · foo.ts, "bar" · 850ms`.
 * Labels prefer file basenames over directories; a total elapsed time is appended
 * when the folded run is slow enough to be meaningful.
 *
 * `Explored N files` counts the distinct files the run READ and only appears when every folded call
 * is a `read_file` — nothing else is a file (memory/skill/session lookups are reads, not files, and
 * `tree`/`list_file` name directories), so those runs keep the count line, whose number and unit
 * always agree.
 */
export function formatExploredActivitySummary(
  parts: ToolCallPart[],
  resolve: (name: string) => ToolPresentation | undefined = getBuiltinToolPresentation
): string | null {
  const list = Array.from(parts);
  if (list.length === 0) return null;

  const counts = countToolActivity(list, resolve);
  const countText = formatToolActivitySummary(counts, collectOtherToolNames(list, resolve));
  if (!countText) return null;

  const labels: ActivityLabel[] = [];
  const seen = new Set<string>();
  for (const part of list) {
    // A call the upstream cut off never touched the path it named; folding that label into the
    // activity line claimed exploration that did not happen.
    if (isInterruptedToolOutput(part.output)) continue;
    const label = extractActivityLabelInfo(part, resolve);
    if (!label || seen.has(label.text)) continue;
    seen.add(label.text);
    labels.push(label);
  }
  // Files first, then search terms, then directories — directories from tree/
  // list_file calls should not crowd out the actual files we touched.
  labels.sort((a, b) => a.tier - b.tier);

  const onlyReads =
    counts.reads > 0 &&
    counts.searches === 0 &&
    counts.edits === 0 &&
    counts.commands === 0 &&
    counts.tasks === 0 &&
    counts.other === 0 &&
    counts.interrupted === 0 &&
    counts.errors === 0;

  // `Explored N files` is a claim about FILES, so N must be the number of distinct files the run
  // read — never `counts.reads`, which is a CALL count. Two reads of one file (chunked
  // `offset`/`limit` reads are the common shape) printed `Explored 2 files` beside a single label,
  // and a run of `memory_read` lookups printed `Explored 4 files` for files it never touched.
  // Measured over 107 real sessions: 73 of 245 such lines disagreed with the paths they named.
  // Anything that is not a plain file read (memory / skill / session lookups, `tree` / `list_file`
  // directories, LSP queries) falls back to the count line, whose unit is what it says it is.
  const exploredFiles = onlyReads ? countExploredFiles(list) : null;
  const head =
    exploredFiles !== null && exploredFiles > 0
      ? exploredFiles === 1
        ? "Explored 1 file"
        : `Explored ${exploredFiles} files`
      : countText;

  const parts2: string[] = [];
  if (labels.length > 0) {
    const shown = labels.slice(0, 2).map((l) => l.text);
    const extra = labels.length - shown.length;
    parts2.push(extra > 0 ? `${shown.join(", ")}, +${extra}` : shown.join(", "));
  }

  // Sum durationMs across the folded tools; only show when meaningful.
  const totalMs = list.reduce((sum, part) => sum + (getDurationMs(part.output) ?? 0), 0);
  if (totalMs >= DURATION_THRESHOLD_MS) {
    parts2.push(formatDuration(totalMs));
  }

  return parts2.length > 0 ? `${head} · ${parts2.join(" · ")}` : head;
}

/**
 * Distinct files the folded run read, or `null` when it cannot be described as file exploration.
 *
 * `null` covers both a call that is not `read_file` and one whose target cannot be resolved: the
 * head then stays the generic count line, so the number and its unit always agree. Paths are
 * normalized (separators, `./`, duplicate slashes) because the same file reached two ways is one
 * explored file.
 */
function countExploredFiles(parts: readonly ToolCallPart[]): number | null {
  const targets = new Set<string>();
  for (const part of parts) {
    if (part.name !== BUILTIN_TOOL_NAMES.readFile) return null;
    const input = parseToolInput(part);
    const path = input && typeof input === "object" ? (input as { path?: unknown }).path : undefined;
    if (typeof path !== "string") return null;
    const normalized = toPosixPath(path.trim())
      .replace(/\/{2,}/g, "/")
      .replace(/^\.\//, "");
    if (!normalized) return null;
    targets.add(normalized);
  }
  return targets.size;
}

/** Count + format in one step (counts only). */
export function summarizeToolActivity(
  parts: Iterable<ToolCallPart>,
  resolve: (name: string) => ToolPresentation | undefined = getBuiltinToolPresentation
): string | null {
  return formatToolActivitySummary(countToolActivity(parts, resolve));
}
