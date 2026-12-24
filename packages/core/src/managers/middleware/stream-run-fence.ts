/**
 * Per-stream run-currency fence for middlewares.
 *
 * A middleware instance is cached across runs, but every run gets its own chat context object.
 * Capturing the run token against that context lets a superseded stream's late hooks (tool
 * callbacks, terminal hooks) be ignored instead of rewriting the transcript/status that now belongs
 * to a newer run or a different session.
 */

import type { RunToken } from "../../agent/run/run-coordinator.js";

export interface StreamRunFence {
  /** Record the current run token for this stream context (call at the start of a stream). */
  capture: (ctx: unknown) => void;
  /** True when this context's captured run has been superseded/invalidated. */
  isSuperseded: (ctx: unknown) => boolean;
}

export function createStreamRunFence(getRunToken?: () => RunToken | null): StreamRunFence {
  const streamRuns = new WeakMap<object, RunToken>();
  return {
    capture: (ctx) => {
      if (!getRunToken) return;
      const token = getRunToken();
      if (token && typeof ctx === "object" && ctx !== null) streamRuns.set(ctx, token);
    },
    isSuperseded: (ctx) => {
      if (typeof ctx !== "object" || ctx === null) return false;
      const token = streamRuns.get(ctx);
      return token !== undefined && !token.isCurrent;
    },
  };
}
