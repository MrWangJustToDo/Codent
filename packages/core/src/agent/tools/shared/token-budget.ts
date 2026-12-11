/**
 * One reading of "how much vision budget is left this turn".
 *
 * Two tools inline images (`read_file`, `webfetch`) and both must answer the same question the same
 * way. The derivation has two traps that make a copy dangerous:
 *
 * - the CONTEXT FILL, not the raw `inputTokens`: an exclusive-cache upstream (Anthropic/DeepSeek
 *   native) reports only the cache-miss part there, which would overstate what is left by orders of
 *   magnitude — see `UsageTracker.getContextFillTokens`;
 * - the 20% headroom, so one image cannot eat the turn's tail and trigger a compaction immediately.
 *
 * `Infinity` on a host with no tracker means "no budget" (the byte/size ceilings still apply), which
 * is what keeps `webfetch`/`read_file` usable on a bare CoreEnv.
 */

import type { UsageTracker } from "../../../runtime-types/hosts.js";

/** Estimated vision tokens still available for image parts this turn. */
export function remainingVisionTokenBudget(usage: UsageTracker | undefined, headroom = 0.8): number {
  if (!usage) return Infinity;
  const limit = usage.getTokenLimit();
  if (limit <= 0) return Infinity;
  const used = usage.getContextFillTokens();
  return Math.max(0, Math.floor((limit - used) * headroom));
}
