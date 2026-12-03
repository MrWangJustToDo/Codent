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
