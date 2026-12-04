/**
 * The input layer's mouse-report filter, with the one read of state it needs.
 *
 * A report normally arrives whole (`ESC [ < 64 ; 37 ; 19 M`), and `isMouseReport` recognises it. But
 * a pty read can split anywhere: the first half looks like a truncated report (`[<64;37`), and the
 * remainder (`;19M`) is indistinguishable from typed text — which is how the report the user saw
 * ended up in the prompt with a fragment-shaped tail behind it. So the filter remembers that a
 * report was cut short and drops the next chunk as well, provided that chunk looks like the rest of
 * one.
 *
 * One instance per process, because stdin is one stream: a split can happen on either side of a
 * surface change (the panel closing is exactly when it bit).
 */

import { isIncompleteMouseReport, isMouseReport, isMouseReportTail } from "./mouse-report.js";

export interface MouseReportFilter {
  /** Whether this chunk has to be dropped. */
  drop: (input: string) => boolean;
  /** Forget a pending tail (a surface change, a test). */
  reset: () => void;
}

export function createMouseReportFilter(): MouseReportFilter {
  let pendingTail = false;
  return {
    drop(input: string): boolean {
      if (pendingTail) {
        pendingTail = false;
        // The remainder of a split report, or a second whole one that arrived in the same read.
        return isMouseReportTail(input) || isMouseReport(input);
      }
      if (isMouseReport(input)) return true;
      if (isIncompleteMouseReport(input)) {
        pendingTail = true;
        return true;
      }
      return false;
    },
    reset(): void {
      pendingTail = false;
    },
  };
}
