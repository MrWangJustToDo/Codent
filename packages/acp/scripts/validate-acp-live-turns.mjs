/**
 * Validates what the LIVE path reports for a turn: the assistant text, and no echo of the prompt.
 *
 * The live path briefly echoed the user's message too (to give the stream a turn boundary). That is
 * the client's own row — `1` came back as `11` after a cancel, once the client stopped deduplicating a
 * row whose turn was gone — so the echo now lives only in the replay, where the client has nothing.
 * Injected `<ctx>` rows must never be reported either. Split out of `validate-acp.mjs`: a different
 * subject from its permission/session suites, and that file is at the line ceiling.
 *
 * Run: node scripts/validate-acp-live-turns.mjs
 */

import { client as createClient, methods } from "@agentclientprotocol/sdk";

import { createAcpAgent } from "../dist/index.mjs";

import { createChecker, finish } from "./acp-report.mjs";
import { baseSnapshot } from "./session-fixture.mjs";

const checker = createChecker();
const check = checker.check;

// ===========================================================================
// G2. A LIVE turn carries its boundary: the user message is reported, once
// ===========================================================================

// The live path used to report assistant text only. Two consecutive replies therefore arrived with
// nothing between them — a client can only render that as one run of text — and a `session/load`
// afterwards added a second copy of the whole conversation. The turn's user message is now part of
// the stream (as it always was in the replay), reported once, with injected context skipped.

let pushLiveMessages = null;
const liveTurnUpdates = [];
const liveTurnClient = createClient({ name: "live-turn-client" }).onNotification(methods.client.session.update, (ctx) =>
  liveTurnUpdates.push(ctx.params)
);
const liveTurnSession = (() => {
  const listeners = new Set();
  let messages = [];
  return {
    id: "agent_live",
    getSnapshot: () => baseSnapshot("agent_live", { messages }),
    getAgentStreamSnapshot: () => null,
    subscribe: (handler) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    dispatch: async (command) => {
      if (command.type === "send") {
        messages = [
          { id: "u-live", role: "user", parts: [{ type: "text", content: "what changed?" }] },
          // Injected context: persisted for the model, never shown to a reader.
          { id: "ctx-live", role: "user", parts: [{ type: "text", content: "<ctx kind=mode>\nnormal\n</ctx>" }] },
          { id: "a-live", role: "assistant", parts: [{ type: "text", content: "the diff" }] },
        ];
        pushLiveMessages = () => {
          for (const listener of listeners) listener({ channel: "messages", payload: messages, ts: Date.now() });
        };
        pushLiveMessages();
      }
      return { ok: true };
    },
  };
})();
const liveTurnApp = createAcpAgent({
  host: {
    async create() {
      return { session: liveTurnSession };
    },
    connect: () => null,
    list: () => [],
    async destroy() {},
  },
  defaults: { model: "fake-model" },
  rootPath: "/ws",
});

await liveTurnClient.connectWith(liveTurnApp, async (cx) => {
  await cx.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
  const started = await cx.request(methods.agent.session.new, { cwd: "/ws", mcpServers: [] });
  liveTurnUpdates.length = 0;
  await cx.request(methods.agent.session.prompt, {
    sessionId: started.sessionId,
    prompt: [{ type: "text", text: "what changed?" }],
  });
  const chunks = liveTurnUpdates
    .map((p) => p.update)
    .filter((u) => u.sessionUpdate === "user_message_chunk" || u.sessionUpdate === "agent_message_chunk");
  // A client that submits a prompt renders it itself: echoing it live is a duplicate turn (reported
  // as `1` → `11` after a cancel, when the client's own optimistic row stops being deduplicated). The
  // REPLAY is the half that must carry the user side — `validate-acp`'s session/load section covers it.
  check(
    "a live turn does NOT echo the user's prompt (the client authored it)",
    chunks.every((u) => u.sessionUpdate !== "user_message_chunk") && chunks.length > 0
  );
  check(
    "the live stream never reports an injected <ctx> row",
    !chunks.some((u) => (u.content?.text ?? "").includes("<ctx kind="))
  );
});

// ===========================================================================
// G3. A transient failure with a live RETRY does not end the turn
// ===========================================================================
//
// The engine's error hook used to settle the attempt as `error` while the recovery layer was about
// to retry it. `error` is not an active status, so `waitForTurnEnd` resolved the prompt right there:
// the client got `end_turn` + a "The run failed." notice, and then the retry kept streaming under a
// prompt that had already returned (and a successful retry looked like a failure). Two guards now
// hold: core never writes that transient `error` (see `validate:status-middleware`), and this host
// keeps the turn open while a retry is live — the second is what this case exercises.
//
// It also pins the retry PROJECTION: ACP v1 has no retry frame, so it rides `_meta.retry` on a
// metadata-only `session_info_update` (the same channel `_meta.diskSessionId` uses).
{
  const updates = [];
  const retryClient = createClient({ name: "retry-client" }).onNotification(methods.client.session.update, (ctx) =>
    updates.push(ctx.params)
  );

  let snapshot = baseSnapshot("agent_retry", { status: "idle" });
  const listeners = new Set();
  const pushState = () => {
    for (const listener of listeners) listener({ channel: "state", payload: snapshot, ts: Date.now() });
  };
  const retry = (attempt) => ({
    strategy: "transient",
    attempt,
    maxAttempts: 3,
    delayMs: 400,
    error: "rate limited",
    startedAt: 1_700_000_000_000,
  });

  const retrySession = {
    id: "agent_retry",
    getSnapshot: () => snapshot,
    getAgentStreamSnapshot: () => null,
    subscribe: (handler) => {
      listeners.add(handler);
      return () => listeners.delete(handler);
    },
    dispatch: async (command) => {
      if (command.type !== "send") return { ok: true };
      snapshot = { ...snapshot, status: "running", error: "" };
      pushState();
      // 1. the attempt fails WHILE the recovery layer schedules a retry — the ordering that used to
      //    resolve the prompt;
      setTimeout(() => {
        snapshot = { ...snapshot, status: "error", error: "rate limited", retry: retry(1) };
        pushState();
      }, 30);
      // 2. the retry starts (status back to running);
      setTimeout(() => {
        snapshot = { ...snapshot, status: "running", error: "", retry: retry(2) };
        pushState();
      }, 380);
      // 3. it succeeds: the retry is cleared and the turn settles normally.
      setTimeout(() => {
        snapshot = { ...snapshot, status: "completed", error: "", retry: null };
        pushState();
      }, 720);
      return { ok: true };
    },
  };

  const retryApp = createAcpAgent({
    host: {
      async create() {
        return { session: retrySession };
      },
      connect: () => null,
      list: () => [],
      async destroy() {},
    },
    defaults: { model: "fake-model" },
    rootPath: "/ws",
  });

  await retryClient.connectWith(retryApp, async (cx) => {
    await cx.request(methods.agent.initialize, { protocolVersion: 1, clientCapabilities: {} });
    const started = await cx.request(methods.agent.session.new, { cwd: "/ws", mcpServers: [] });
    updates.length = 0;

    let settled = false;
    const prompt = cx
      .request(methods.agent.session.prompt, {
        sessionId: started.sessionId,
        prompt: [{ type: "text", text: "answer me" }],
      })
      .then((value) => {
        settled = true;
        return value;
      });

    // Past the transient `error` frame, well before the retry succeeds.
    await new Promise((resolve) => setTimeout(resolve, 200));
    check("a transient error with a live retry does NOT resolve the prompt", settled === false);

    const value = await prompt;
    check("the turn then settles normally once the retry succeeds", value.stopReason === "end_turn");

    const failureNotices = updates.filter(
      (frame) =>
        frame.update?.sessionUpdate === "agent_message_chunk" &&
        (frame.update.content?.text ?? "").includes("The run failed")
    );
    check("a retried failure is not reported to the client as a failed run", failureNotices.length === 0);

    const retryFrames = updates
      .map((frame) => frame.update)
      .filter((update) => update.sessionUpdate === "session_info_update" && update._meta?.retry);
    check(
      "the live retry is projected in _meta.retry",
      retryFrames.length >= 1 && retryFrames[0]._meta.retry.strategy === "transient"
    );
    check(
      "…with the attempt counters the client renders",
      retryFrames[0]._meta.retry.attempt >= 1 && retryFrames[0]._meta.retry.maxAttempts === 3
    );
    const clearedFrames = updates
      .map((frame) => frame.update)
      .filter((update) => update.sessionUpdate === "session_info_update" && update._meta?.retry === null);
    check("and the settlement clears it (one explicit null frame)", clearedFrames.length === 1);
  });
}

finish(checker.failures);
