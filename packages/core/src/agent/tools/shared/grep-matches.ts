/**
 * One rule for "which grep rows are matches".
 *
 * Context rows are DISPLAY lines: they are not counted by `offset`/`limit`, not counted in the UI
 * summary, and not presented to the model as hits. Four call sites had each re-derived that filter
 * (and one of them drifted — a single hit with `context: 3` read as "7 matches"). The rule lives
 * here so a new reader cannot pick a fifth spelling.
 */

/** The only field the rule reads; a structural subset of the schema's match row. */
export interface GrepMatchRow {
  kind?: string;
}

/** A real match row — everything that is NOT an explicit `context` row. */
export function isGrepMatchRow<T extends GrepMatchRow>(row: T): boolean {
  return row.kind !== "context";
}

/** The match rows only (display / pagination view). */
export function grepMatchRows<T extends GrepMatchRow>(rows: readonly T[]): T[] {
  return rows.filter(isGrepMatchRow);
}

/** How many real matches (never context rows). */
export function countGrepMatches(rows: readonly GrepMatchRow[]): number {
  let count = 0;
  for (const row of rows) if (isGrepMatchRow(row)) count += 1;
  return count;
}

/** Structural subset of a grep result row that decides its display mode. */
export interface GrepDisplayRow extends GrepMatchRow {
  file: string;
  lineNumber: number;
  content?: string;
}

export type GrepDisplayMode = "content" | "files" | "count";

/**
 * Which display mode a grep result is in, derived from its rows (the result carries no explicit
 * mode). `files_with_matches` rows are `{file, lineNumber: 0, content: ""}`; `count` rows are
 * `{file, lineNumber: 0, content: "Count: N"}`. Both shared the old `file:?` rendering.
 */
export function grepDisplayMode(rows: readonly GrepDisplayRow[]): GrepDisplayMode {
  if (rows.length === 0) return "content";
  if (rows.every((row) => row.lineNumber === 0 && row.content === "")) return "files";
  if (rows.every((row) => row.lineNumber === 0 && parseGrepCount(row.content) !== undefined)) return "count";
  return "content";
}

/** Prefix of the serialized per-file count row stored in `content` for `outputMode: "count"`. */
const GREP_COUNT_PREFIX = "Count: ";

/** Build the `content` value of one `count`-mode row. */
export function formatGrepCount(count: number): string {
  return `${GREP_COUNT_PREFIX}${count}`;
}

/** Parse the match count from a `count`-mode row's `content` (undefined for other rows). */
export function parseGrepCount(content: string | undefined): number | undefined {
  if (typeof content !== "string" || !content.startsWith(GREP_COUNT_PREFIX)) return undefined;
  const raw = content.slice(GREP_COUNT_PREFIX.length).trim();
  if (raw.length === 0) return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Sum the per-file counts of a `count`-mode result page. */
export function sumGrepCounts(rows: readonly GrepDisplayRow[]): number {
  let total = 0;
  for (const row of rows) total += parseGrepCount(row.content) ?? 0;
  return total;
}

/** Resolve the display mode from the result's explicit `outputMode` (falling back for legacy rows). */
export function grepOutputDisplayMode(
  outputMode: string | undefined,
  rows: readonly GrepDisplayRow[]
): GrepDisplayMode {
  if (outputMode === "count") return "count";
  if (outputMode === "files_with_matches") return "files";
  if (outputMode === "content") return "content";
  return grepDisplayMode(rows);
}
