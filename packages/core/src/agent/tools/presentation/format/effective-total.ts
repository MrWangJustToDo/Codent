/**
 * Effective total for a paginated tool result.
 *
 * A reported total can be stale or inconsistent with the returned page (legacy persisted parts).
 * The page itself proves at least `offset + returned` items existed; never report less than that,
 * and treat an absent total as that page floor too (same rule the body header and summary use).
 */
export function effectivePageTotal(
  reportedTotal: number | undefined,
  offset: number | undefined,
  returned: number
): number {
  const pageFloor = returned > 0 ? (offset ?? 0) + returned : 0;
  return reportedTotal === undefined ? pageFloor : Math.max(reportedTotal, pageFloor);
}
