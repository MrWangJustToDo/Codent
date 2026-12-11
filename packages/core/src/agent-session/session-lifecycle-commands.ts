/**
 * Session-side helpers for rename / new-session commands (Host process only).
 */

import { dehydrateUIMessages } from "../agent/media/media-utils.js";
import { TITLE_SYSTEM_PROMPT } from "../agent/prompt/session-summary-prompts.js";
import { partTextContent } from "../agent/stream/message-parts.js";
import { isContextUIMessage } from "../agent/turn-context";
import { resolveTextAdapterForManaged } from "../managers/run-agent.js";
import { runSideTextQuery } from "../models/adapter/side-text-query.js";
import { errorMessage, toError } from "../utils/errors.js";
import { extractTextFromContent } from "../utils/message-content.js";

import type { ManagedAgent } from "../managers/managed-agent.js";
import type { UIMessage } from "@tanstack/ai";

export async function generateAndApplySessionTitle(
  managed: ManagedAgent
): Promise<{ ok: true; name: string } | { ok: false; error: string }> {
  const session = managed.getSessionData();
  const store = managed.getSessionStore();
  if (!session || !store) {
    return { ok: false, error: "No active session" };
  }
  // The side query below is an await; a `/new` or `/resume` during it replaces the live session.
  // The spend belongs to the session that asked (the same guard the display-name write uses).
  const epoch = managed.captureEpoch();

  const textAdapter = await resolveTextAdapterForManaged(managed);
  if (!textAdapter) {
    return { ok: false, error: "No text adapter available for title generation" };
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
        // and a stale one must not be filed under the target (or spend its usage there).
        if (!epoch.isCurrent()) return;
        const { type, ...payload } = event;
        managed.emitEvent(type, payload, { sessionId: session.id });
      },
    });
    // Booked only while the asking session is still live: `managed.usage` is the tracker of
    // whatever session is current, so an unguarded add charged this title to the next session.
    if (usage && epoch.isCurrent()) {
      managed.usage.addTotal(usage);
    }
    const generated = text.trim().slice(0, 80);
    if (!generated) {
      if (epoch.isCurrent()) {
        managed.emitEvent("session:title", { ok: false, error: "model returned an empty title" });
      }
      return { ok: false, error: "Failed to generate title" };
    }
    const previousName = session.name;
    session.name = generated;
    // The summarizer call is an await: a `/resume` or `/new` during it replaces the live session.
    // The write below assembles its input from the CURRENT host, so it would save the TARGET's file;
    // the display-name broadcast and the event would land there too. `epoch.isCurrent()` is what
    // keeps a title generated for the leaving conversation from being claimed as a save of it.
    if (epoch.isCurrent()) {
      // Route through `setDisplayName` so the state channel broadcasts the new title (a raw
      // `managed.name = …` write never notified subscribers).
      managed.setDisplayName(generated);
    }
    // The receipt must describe the WRITE, not the intent: during a switch the persistence gate
    // refuses the write, and reporting `ok` left the user with a title that silently reverted on
    // the next resume.
    const persisted = await managed.persistSessionNow();
    // Same rule as the rename path: the write lands on whichever session the host holds when it
    // runs, so a switch during the await means this title never reached its own file.
    const landed = persisted && epoch.isCurrent();
    if (!landed) {
      // The write did NOT land, so the new name must not survive in memory either: the panel would
      // show a title that silently reverts on the next resume, beside an `ok:false` receipt.
      if (previousName !== undefined) {
        session.name = previousName;
        if (epoch.isCurrent()) managed.setDisplayName(previousName);
      }
      if (epoch.isCurrent()) {
        managed.emitEvent("session:title", { ok: false, error: "the session could not be saved" });
      }
      return { ok: false, error: "Title generated but the session could not be saved" };
    }
    if (epoch.isCurrent()) managed.emitEvent("session:title", { ok: true, name: generated });
    return { ok: true, name: generated };
  } catch (error) {
    const err = toError(error);
    if (epoch.isCurrent()) {
      managed.emitEvent("session:title", { ok: false, error: err.message });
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
  // The persist below is an await, so a `/resume` or `/new` can replace the live session while it
  // runs. The disk write (and `session.name`) belongs to the session the rename describes; the
  // display-name write and the event belong to whatever session is CURRENT — the same split the
  // auto-title path already applies.
  const epoch = managed.captureEpoch();
  const session = managed.getSessionData();
  const previousName = session?.name;
  managed.setDisplayName(trimmed);
  if (session) {
    session.name = trimmed;
    // Same rule as the auto-title path: report what the disk write did. `persistSessionNow`
    // refuses while a session switch is in flight, so an unconditional `ok` was a false receipt.
    const persisted = await managed.persistSessionNow();
    // `persistSessionNow()` assembles its input from the CURRENT host, so a switch during the await
    // writes the TARGET's file. That is not this rename landing: reporting `ok` claimed a save of a
    // session whose file was never touched.
    const landed = persisted && epoch.isCurrent();
    if (!landed) {
      // Undo the in-memory change, so the panel does not keep a name that reverts on resume — but
      // only while this rename still owns the live session: after a switch the display name
      // belongs to the TARGET, and writing the leaving session's old name over it left the panel
      // and the persisted `SessionData` disagreeing.
      if (previousName !== undefined) {
        session.name = previousName;
        if (epoch.isCurrent()) managed.setDisplayName(previousName);
      }
      if (epoch.isCurrent()) {
        managed.emitEvent("session:title", { ok: false, error: "the session could not be saved" });
      }
      return { ok: false, error: "Rename could not be saved" };
    }
  }
  // Same event as the auto-title path: both change the user-visible name, and a reader greps one
  // fact. (`setDisplayName` only re-emits `agent:state`.)
  if (epoch.isCurrent()) managed.emitEvent("session:title", { ok: true, name: trimmed });
  return { ok: true, name: trimmed };
}

export async function startNewDiskSession(
  managed: ManagedAgent
): Promise<{ ok: true; sessionId: string } | { ok: false; error: string }> {
  try {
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
      if (message.role === "user" && !isContextUIMessage(message)) {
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
  const store = managed.getSessionStore();
  if (!store || !managed.getSessionData()) {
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
  const result = await managed.sessionLifecycle.branchTransaction(options.mode, async () => {
    const source = managed.getSessionData();
    if (!source) return { ok: false, error: "No active session" };

    // A queued persist still targets the source session. Drain it before branching so the
    // new session cannot observe or race a late source write.
    await managed.session.awaitPersistIdle();

    // Branch from the live channel so unsaved turns are included. Dehydrate first: the
    // channel holds hydrated media (inline base64 / data URLs), but the session log
    // stores `media://` refs — writing it raw would bake base64 into the append-only log
    // and leave it there forever (later saves only append). The canonical persist path
    // (`SessionService.persistSession`) dehydrates for exactly this reason.
    const liveMessages = (managed.getUI()?.getMessages() ?? source.uiMessages) as UIMessage[];
    const messages = (await dehydrateUIMessages(liveMessages, { env: store.getEnv() })) as UIMessage[];

    let upToIndex: number | undefined;
    if (options.mode === "fork") {
      const index = resolveForkIndex(messages, options.upToMessageId?.trim());
      if (index <= 0) {
        return { ok: false, error: "Fork point must be an earlier user message with messages before it" };
      }
      // The picker only offers user messages, but a hand-typed id (or an out-of-range
      // index) could name an assistant/tool message — reject it rather than forking there.
      if (messages[index]?.role !== "user" || isContextUIMessage(messages[index]!)) {
        return { ok: false, error: "Fork point must be a user message" };
      }
      upToIndex = index;
      forkText = uiMessageText(messages[index]!);
    }

    const newSession = store.branchFrom(source, {
      ...(upToIndex !== undefined ? { upToIndex } : {}),
      ...(options.name ? { name: options.name } : {}),
      messages: messages as never,
    });

    await store.save(newSession);
    // `resumeInner` acquires the new id and releases the session being left only after a
    // successful restore, so a branch needs no compensating release here.
    return { ok: true as const, sessionId: newSession.id };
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
