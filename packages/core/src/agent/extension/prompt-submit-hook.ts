/**
 * One `prompt:submit` interception per admitted user message.
 *
 * The sibling of `tool-before-hook.ts`, and deliberately much smaller: the event, the registration
 * surface (`ctx.on("prompt:submit", …)` on the same bus) and the pattern matching are identical, and
 * only the failure policy differs.
 *
 * - `tool:before` fails **closed** — a guard that cannot produce a verdict must not approve a call
 *   that is about to run.
 * - `prompt:submit` fails **open** — a hook that crashed (or timed out) must not swallow the message a
 *   human just typed. It is unrecoverable: the transcript never received it, so nothing can replay
 *   it. A hook's explicit `exit 2` is still a veto; that is the config surface's stated contract, and
 *   it is not reachable through the failure path.
 */

import { isInterceptorTimedOut } from "../agent-event-bus";

import type { PromptSubmitEvent } from "./lifecycle-event-types.js";
import type { ExtensionRunner } from "./runner.js";

export interface PromptSubmitHookInput {
  /** The user's message, text only (a multimodal message contributes its text parts). */
  prompt: string;
  /** Root agent id. Folded in by the caller that owns the identity. */
  agentId: string;
  /** Active disk session id, when the host bound one. */
  sessionId?: string;
}

/** What the chain decided. `skip` refuses the message, `reason` is what the host shows. */
export interface PromptSubmitVerdict {
  skip: boolean;
  reason?: string;
}

/** Emit the interceptable event once and return its verdict. */
export async function emitPromptSubmitHook(
  runner: ExtensionRunner,
  input: PromptSubmitHookInput
): Promise<PromptSubmitVerdict> {
  const event: PromptSubmitEvent = {
    type: "prompt:submit",
    payload: {
      prompt: input.prompt,
      agentId: input.agentId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    },
    defaultReturn: undefined,
  };
  await runner.getEventBus().intercept(event);
  // Only a timeout sets `skip` as the bus's own bookkeeping and must be ignored. A throwing handler
  // marks `handlerError` but the chain continues, so a later handler's explicit veto (`exit 2`) is
  // still a real verdict and must not be swallowed by the earlier failure.
  if (isInterceptorTimedOut(event)) return { skip: false };
  return event.reason === undefined
    ? { skip: event.skip === true }
    : { skip: event.skip === true, reason: event.reason };
}
