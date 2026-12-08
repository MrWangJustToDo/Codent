/**
 * The `prompt:submit` interceptor event.
 *
 * The only run-lifecycle point that is an interceptor, and the reason is the verdict: a hook has to be
 * able to refuse a user message BEFORE it reaches the transcript, and an observer cannot (extension
 * observers are synchronous and cannot await a shell command). The other lifecycle moments —
 * `agent:stop`, `subagent:stop`, `compact:before` — are served by the events the run ALREADY emits
 * (`agent:stop`, `compaction:<kind>-start`), so their payload types stay with those events and a hook
 * subscribes instead of a controller dispatching out of band.
 *
 * Split out of `types.ts` when that file hit the `max-lines` ceiling, and re-exported from there so
 * every `./types.js` import keeps working.
 */

import type { InterceptableEvent } from "./types.js";

export interface PromptSubmitPayload {
  /** The user's message, text only (a multimodal message contributes its text parts). */
  prompt: string;
  /** Root agent id (the runtime's identity, not the on-disk session id). */
  agentId: string;
  /** Active disk session id, when the host bound one. */
  sessionId?: string;
}

/**
 * Fires when a user message is admitted, BEFORE it is written to the transcript.
 *
 * The one lifecycle point with a veto: setting `skip` refuses the message (with `reason` reported to
 * the host), which is how a config hook can enforce "no prompt mentioning production credentials".
 * It fails OPEN on a broken hook — losing the user's message because a script crashed is worse than
 * letting the message through — unlike `tool:before`, which fails closed.
 */
export interface PromptSubmitEvent extends InterceptableEvent<PromptSubmitPayload> {
  type: "prompt:submit";
  payload: PromptSubmitPayload;
}
