/**
 * Session-side helpers for rename / new-session commands (Host process only).
 */

import { isCompactionSummaryUIMessage } from "../agent/compaction/compaction-summary.js";
import { dehydrateUIMessages } from "../agent/media/media-utils.js";
import { TITLE_SYSTEM_PROMPT } from "../agent/prompt/session-summary-prompts.js";
import { partTextContent } from "../agent/stream/message-parts.js";
import { isContextUIMessage } from "../agent/turn-context";
import { resolveTextAdapterForManaged } from "../managers/run-agent.js";
import { runSideTextQuery } from "../models/adapter/side-text-query.js";
import { errorMessage, toError } from "../utils/errors.js";
import { extractTextFromContent } from "../utils/message-content.js";

import type { SessionData } from "../agent/persistence/types.js";
import type { ManagedAgent } from "../managers/managed-agent.js";
import type { Epoch } from "../runtime-types/epoch.js";
import type { UIMessage } from "@tanstack/ai";

/** The write guards live on the captured epoch (satisfied by the real `Epoch`). */
type EpochLike = Pick<Epoch, "isCurrent" | "isStable">;

const epochIsStable = (epoch: EpochLike | undefined): boolean => (epoch ? epoch.isStable() : true);

/**
 * The one title/rename write path: delegate to `SessionService.writeSessionName` (the single
 * authoritative optimistic-update / persist / rollback implementation), persist through the host,
 * and report the WRITE's outcome rather than the intent. A switch during the await does not turn a
 * persisted write into a failure: the leaving record keeps the written name, while the display/event
 * are only touched while this session is still stable (never against the target).
 */
async function applyPersistedName(
  managed: ManagedAgent,
  session: SessionData,
  name: string,
  previousName: string | undefined,
  epoch: EpochLike | undefined,
  options: { saveFailedError: string; runId?: string | null }
): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
  const service = managed.session;
  if (service.getSessionData() !== session) {
    return { ok: false, error: options.saveFailedError };
  }
  const eventOptions = options.runId !== undefined ? { runId: options.runId } : undefined;
  const outcome = await service.writeSessionName({
    name,
    ...(previousName !== undefined ? { previousName } : {}),
    ...(epoch ? { epoch } : {}),
    isStable: () => managed.isDestroyed?.() !== true,
    persist: () => managed.persistSessionNow(options.runId),
    onDisplayName: (next) => managed.setDisplayName(next),
  });
  if (!outcome.ok) {
    if (outcome.stable) {
      managed.emitEvent("session:title", { ok: false, error: "the session could not be saved" }, eventOptions);
    }
    return { ok: false, error: options.saveFailedError };
  }
  if (outcome.stable) managed.emitEvent("session:title", { ok: true, name }, eventOptions);
  return { ok: true, name };
}

export async function generateAndApplySessionTitle(
  managed: ManagedAgent
): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
  const session = managed.getSessionData();
  if (!session || !managed.session.getCatalog()) {
    return { ok: false, error: "No active session" };
  }
  // The side query below is an await; a `/new` or `/resume` during it replaces the live session.
  // The spend belongs to the session that asked (the same guard the display-name write uses).
  const epoch = managed.captureEpoch();
  // Capture the run too, INCLUDING "none" (null): a title started while idle must not be stamped
  // with a new run that starts before the side query finishes.
  const titleRunId = managed.getCurrentRunId?.() ?? null;
  if (managed.isDestroyed?.() === true) return { ok: false, error: "Agent has been destroyed" };

  const textAdapter = resolveTextAdapterForManaged(managed);
  if (!textAdapter) {
    return { ok: false, error: "No text adapter available for title generation" };
  }
  if (!epochIsStable(epoch) || managed.isDestroyed?.() === true) {
    return { ok: false, error: "Session changed before the title could be generated" };
  }

  const messages = managed.getCanonicalFromUI();
  const recentText = messages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .slice(-4)
    .map((m) => extractTextFromContent(m.content))
    .filter(Boolean)
    .join("\n")
    .slice(-1000);

  if (!recentText) {
    return { ok: false, error: "No conversation content to generate title from" };
  }

  try {
    const { text, usage } = await runSideTextQuery(textAdapter, {
      systemPrompt: TITLE_SYSTEM_PROMPT,
      userPrompt: recentText,
      maxOutputTokens: 60,
      purpose: "title",
      onEvent: (event) => {
        // A side query outlives a switch: its completion row belongs to the session that asked,
        // and a stale one must not be filed under the target (or spend its usage there). Pin the
        // RUN too: a new run in the same session must not claim this side query's rows.
        if (!epochIsStable(epoch) || managed.isDestroyed?.() === true) return;
        const { type, ...payload } = event;
        managed.emitEvent(type, payload, { sessionId: session.id, runId: titleRunId });
      },
    });
    // Booked only while the asking session is still live (stable): `managed.usage` is the tracker
    // of whatever session is current, so an unguarded add charged this title to the next session.
    if (usage && epochIsStable(epoch) && managed.isDestroyed?.() !== true) {
      managed.usage.addTotal(usage);
    }
    const generated = text.trim().slice(0, 80);
    if (!generated) {
      if (epochIsStable(epoch) && managed.isDestroyed?.() !== true) {
        managed.emitEvent(
          "session:title",
          { ok: false, error: "model returned an empty title" },
          { runId: titleRunId }
        );
      }
      return { ok: false, error: "Failed to generate title" };
    }
    if (!epochIsStable(epoch) || managed.isDestroyed?.() === true) {
      return { ok: false, error: "Session changed before the title could be applied" };
    }
    const previousName = session.name;
    return await applyPersistedName(managed, session, generated, previousName, epoch, {
      saveFailedError: "Title generated but the session could not be saved",
      runId: titleRunId,
    });
  } catch (error) {
    const err = toError(error);
    if (epochIsStable(epoch) && managed.isDestroyed?.() !== true) {
      managed.emitEvent("session:title", { ok: false, error: err.message }, { runId: titleRunId });
    }
    return { ok: false, error: `Title generation failed: ${err.message}` };
  }
}

export async function applySessionRename(
  managed: ManagedAgent,
  name: string
): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
  const trimmed = name.trim();
  if (!trimmed) {
    return { ok: false, error: "Name is required" };
  }
  if (managed.isDestroyed?.() === true) {
    return { ok: false, error: "Agent has been destroyed" };
  }
  // The persist below is an await, so a `/resume` or `/new` can replace the live session while it
  // runs. The disk write (and `session.name`) belongs to the session the rename describes; the
  // display-name write and the event belong to whatever session is CURRENT — the same split the
  // auto-title path already applies.
  const epoch = managed.captureEpoch();
  const runId = managed.getCurrentRunId?.() ?? null;
  const session = managed.getSessionData();
  if (!session) {
    return { ok: false, error: "No active session" };
  }
  return applyPersistedName(managed, session, trimmed, session.name, epoch, {
    saveFailedError: "Rename could not be saved",
    runId,
  });
}

export async function startNewDiskSession(
  managed: ManagedAgent
): Promise<{ ok: true; sessionId: string } | { ok: false; error: string }> {
  try {
    // `newSessionInner` mirrors the new record's name at adoption; a second broadcast here could
    // land after a later switch and overwrite its display name.
    const session = await managed.sessionLifecycle.newSession("session-new");
    return { ok: true, sessionId: session.id };
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
}

/** Plain text of a UI message's text parts (used to hand a fork point back to the editor). */
function uiMessageText(message: UIMessage): string {
  const parts = Array.isArray(message.parts) ? message.parts : [];
  return parts
    .map((part) => partTextContent(part as { type?: string; content?: unknown }))
    .filter(Boolean)
    .join("\n")
    .trim();
}

/**
 * Resolve a fork selector to a message index: either a message id, or a 1-based index
 * into the genuine user messages (the list the `/fork` picker shows, synthetic `<ctx>`
 * messages excluded). Returns -1 when it matches nothing.
 */
function resolveForkIndex(messages: UIMessage[], raw: string | undefined): number {
  if (!raw) return -1;
  if (/^\d+$/.test(raw)) {
    const nth = Number(raw);
    if (nth < 1) return -1;
    let seen = 0;
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i]!;
      if (message.role === "user" && !isContextUIMessage(message) && !isCompactionSummaryUIMessage(message)) {
        seen += 1;
        if (seen === nth) return i;
      }
    }
    return -1;
  }
  return messages.findIndex((message) => message.id === raw);
}

/**
 * Clone (`mode: "clone"`) or fork (`mode: "fork"`) the current session into a new one
 * and switch to it. `/clone` copies the whole transcript; `/fork` copies the messages
 * strictly before the chosen user message and returns that message's text for the caller
 * to put back in the editor. The fork point is selected by message id, or by a 1-based
 * index into the session's (genuine) user messages. The source session is left untouched.
 *
 * Refused while a run is active (the channel would be a half-finished turn). Preparation and
 * commit run under `SessionLifecycleService.branchTransaction` — the same lock as a resume, so
 * another switch cannot replace the source between the snapshot and the adoption.
 */
export async function branchSession(
  managed: ManagedAgent,
  options: { mode: "clone" | "fork"; upToMessageId?: string; name?: string }
): Promise<
  | { ok: true; sessionId: string; name: string; model: string; uiMessages: UIMessage[]; forkText?: string }
  | { ok: false; error: string }
> {
  const catalog = managed.session.getCatalog();
  if (!catalog || !managed.getSessionData()) {
    return { ok: false, error: "No active session" };
  }

  // Fast refusal for a user command issued while a switch is already queued. The real
  // serialization is `branchTransaction` below: this check alone was the reported race.
  if (managed.isSessionSwitching?.()) {
    return { ok: false, error: `Session is switching — try again when it finishes.` };
  }

  if (managed.getChatController()?.isRunActive?.()) {
    return { ok: false, error: `Cannot ${options.mode} while the agent is running — stop it first (Esc).` };
  }

  let forkText: string | undefined;

  // Preparation and commit are ONE transaction. Reading the source, dehydrating and writing the
  // branch are several awaits; outside the lock another `/resume`/`/new` could replace the source
  // between them, producing a branch whose metadata came from one session and whose messages came
  // from another. `resumeInner` runs inside the same lock (calling `restoreSession` here would
  // queue behind this transaction and deadlock).
  const result = await managed.sessionLifecycle.branchTransaction(options.mode, async (context) => {
    const staleResult = { ok: false as const, error: "Session switch timed out" };
    if (context.isStale()) return staleResult;
    const source = managed.getSessionData();
    if (!source) return { ok: false, error: "No active session" };

    // A queued persist still targets the source session. Drain it before branching so the
    // new session cannot observe or race a late source write.
    await managed.session.awaitPersistIdle();
    if (context.isStale()) return staleResult;

    // Branch from the live channel so unsaved turns are included. Dehydrate first: the
    // channel holds hydrated media (inline base64 / data URLs), but the session log
    // stores `media://` refs — writing it raw would bake base64 into the append-only log
    // and leave it there forever (later saves only append). The canonical persist path
    // (`SessionService.persistSession`) dehydrates for exactly this reason.
    const liveMessages = (managed.getUI()?.getMessages() ?? source.uiMessages) as UIMessage[];
    const messages = (await dehydrateUIMessages(liveMessages, { env: catalog.getEnv() })) as UIMessage[];
    if (context.isStale()) return staleResult;

    let upToIndex: number | undefined;
    if (options.mode === "fork") {
      const index = resolveForkIndex(messages, options.upToMessageId?.trim());
      if (index <= 0) {
        return { ok: false, error: "Fork point must be an earlier user message with messages before it" };
      }
      // The picker only offers user messages, but a hand-typed id (or an out-of-range
      // index) could name an assistant/tool message — reject it rather than forking there.
      if (
        messages[index]?.role !== "user" ||
        isContextUIMessage(messages[index]!) ||
        isCompactionSummaryUIMessage(messages[index]!)
      ) {
        return { ok: false, error: "Fork point must be a user message" };
      }
      upToIndex = index;
      forkText = uiMessageText(messages[index]!);
    }

    const branch = catalog.branchFrom(source, {
      ...(upToIndex !== undefined ? { upToIndex } : {}),
      ...(options.name ? { name: options.name } : {}),
      messages: messages as never,
    });
    if (context.isStale()) return staleResult;
    try {
      await catalog.save(branch);
    } catch (error) {
      // A failed save must not leave a half-written branch behind; clean up best-effort.
      try {
        await catalog.delete(branch.id);
      } catch {
        // Preserve the original save error.
      }
      throw error;
    }
    if (context.isStale()) {
      // The switch timed out while the branch save was in flight: remove the branch immediately so
      // it cannot linger even if the late cleanup path is not reached.
      try {
        await catalog.delete(branch.id);
      } catch {
        // Best-effort; branchTransaction's late cleanup also tracks the result.
      }
      return staleResult;
    }
    // `resumeInner` acquires the new id and releases the session being left only after a
    // successful restore, so a branch needs no compensating release here.
    return { ok: true as const, sessionId: branch.id };
  });

  if (!result.ok) return result;

  return {
    ok: true,
    sessionId: result.session.id,
    name: result.session.name,
    model: result.session.model,
    uiMessages: result.session.uiMessages,
    ...(forkText ? { forkText } : {}),
  };
}
