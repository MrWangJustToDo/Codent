/**
 * Validates the turn/message boundary events.
 *
 * The hook that matters is `onIteration`, not `onStart`: TanStack calls `onStart` once per `chat()`
 * and fires `onIteration` once per model call, so a boundary derived from `onStart` reports index 1
 * for every turn of a tool-using run. `index` is the RUN-scoped model turn (it keeps counting across
 * the chat pump's per-tool-phase chats), NOT `agent:iteration.current`, which restarts at 1 for each
 * chat. This drives the real hook sequence an engine produces.
 *
 * Run: pnpm --filter @codent/core run validate:extension-turn-events
 */
import assert from "node:assert/strict";

import { UsageTracker, createLifecycleMiddleware } from "../dist/dev.mjs";

function drive(runToken = "turn-1") {
  const events = [];
  const middleware = createLifecycleMiddleware({
    usage: new UsageTracker(),
    getPricing: () => null,
    getRunToken: () => runToken,
    maxIterations: 5,
    emitEvent: (type, payload) => events.push({ type, payload }),
  });
  const ctx = { model: "fake-model", iteration: 0, messages: [], toolNames: [] };
  const of = (type) => events.filter((event) => event.type === type);
  const beginTurn = (iteration) => {
    ctx.iteration = iteration;
    middleware.onIteration(ctx, { iteration });
  };
  return { events, middleware, ctx, of, beginTurn };
}

// ── 0. a failed turn is NOT closed ───────────────────────────────────────────
// `turn:end` means a NORMAL end. A stream/provider failure leaves the turn unclosed on purpose:
// the run's terminal fact is `agent:stop` (with `outcome`), which fires on every branch. Pairing
// start/end would count an errored turn as finished.
{
  const { middleware, ctx, of, beginTurn } = drive();
  middleware.onStart(ctx);
  beginTurn(0);
  middleware.onChunk(ctx, { type: "TEXT_MESSAGE_START", messageId: "msg-err" });
  middleware.onChunk(ctx, { type: "TEXT_MESSAGE_CONTENT", delta: "partial" });
  middleware.onChunk(ctx, { type: "RUN_ERROR", error: "provider exploded" });
  assert.equal(of("turn:start").length, 1);
  assert.equal(of("turn:end").length, 0, "a RUN_ERROR must not emit turn:end");
  assert.equal(of("message:end").length, 0, "…nor a message:end");
  middleware.onFinish(ctx, { finishReason: "error" });
  assert.equal(of("turn:end").length, 0, "onFinish does not close it either");
}

// ── 1. one text turn: a start, one message bracket, one end ─────────────────
{
  const { middleware, ctx, of, beginTurn } = drive();
  middleware.onStart(ctx);
  beginTurn(0);
  middleware.onChunk(ctx, { type: "TEXT_MESSAGE_START", messageId: "msg-1" });
  middleware.onChunk(ctx, { type: "TEXT_MESSAGE_CONTENT", delta: "hel" });
  middleware.onChunk(ctx, { type: "TEXT_MESSAGE_CONTENT", delta: "lo" });
  middleware.onChunk(ctx, { type: "RUN_FINISHED", finishReason: "stop" });

  assert.deepEqual(
    of("turn:start").map((e) => e.payload),
    [{ turnIndex: 1, chatMaxIterations: 5 }]
  );
  const starts = of("message:start");
  assert.equal(starts.length, 1, "one assistant message per turn opens once");
  assert.equal(starts[0].payload.firstOutput, true, "the run's first assistant output is flagged");

  const ends = of("message:end");
  assert.equal(ends.length, 1);
  // Metadata only: the message text lives on the transcript (`ctx.getMessages()`), not on a frame every
  // wildcard subscriber receives.
  assert.equal("text" in ends[0].payload, false, "message:end carries no assistant text");
  assert.equal(ends[0].payload.messageId, of("message:start")[0].payload.messageId);
  assert.equal(ends[0].payload.finishReason, "stop");
  assert.deepEqual(
    of("turn:end").map((e) => e.payload),
    [{ turnIndex: 1, finishReason: "stop", toolCalls: 0 }]
  );
}

// ── 2. a second turn advances the index, resets the payload, and is not "first" ─
{
  const { middleware, ctx, of, beginTurn } = drive();
  middleware.onStart(ctx);
  beginTurn(0);
  middleware.onChunk(ctx, { type: "TEXT_MESSAGE_START", messageId: "m1" });
  middleware.onChunk(ctx, { type: "TEXT_MESSAGE_CONTENT", delta: "one" });
  middleware.onChunk(ctx, { type: "TOOL_CALL_START", toolCallId: "c1", toolName: "read_file" });
  middleware.onChunk(ctx, { type: "RUN_FINISHED", finishReason: "tool_calls" });

  beginTurn(1);
  middleware.onChunk(ctx, { type: "TEXT_MESSAGE_START", messageId: "m2" });
  middleware.onChunk(ctx, { type: "TEXT_MESSAGE_CONTENT", delta: "two" });
  middleware.onChunk(ctx, { type: "RUN_FINISHED", finishReason: "stop" });

  assert.deepEqual(
    of("turn:start").map((e) => e.payload.turnIndex),
    [1, 2],
    "the turn index advances per model call within the run"
  );
  assert.deepEqual(
    of("turn:end").map((e) => ({ turnIndex: e.payload.turnIndex, toolCalls: e.payload.toolCalls })),
    [
      { turnIndex: 1, toolCalls: 1 },
      { turnIndex: 2, toolCalls: 0 },
    ],
    "tool calls are per turn, not cumulative"
  );
  // Each message closes with its OWN counts; the text is no longer carried at all.
  assert.deepEqual(
    of("message:end").map((e) => e.payload.toolCalls),
    [1, 0],
    "each message reports its own tool-call count"
  );
  assert.deepEqual(
    of("message:end").map((e) => e.payload.messageId),
    of("message:start").map((e) => e.payload.messageId),
    "…and pairs with the message it opened"
  );
  assert.deepEqual(
    of("message:start").map((e) => e.payload.firstOutput),
    [true, false]
  );
}

// ── 2b. a chat pump's next chat continues the numbering (each engine starts at 0) ─────────
//
// `agent:iteration.current` restarts per chat; the turn index must not. This is the shape that made
// a root turn report index 1 on every tool phase before the index was made run-scoped.
{
  const { middleware, ctx, of, beginTurn } = drive();
  middleware.onStart(ctx);
  beginTurn(0);
  middleware.onChunk(ctx, { type: "RUN_FINISHED", finishReason: "tool_calls" });

  middleware.onStart(ctx); // next tool-phase pump: a fresh engine, iteration 0 again
  beginTurn(0);
  middleware.onChunk(ctx, { type: "RUN_FINISHED", finishReason: "stop" });

  assert.deepEqual(
    of("turn:start").map((e) => e.payload.turnIndex),
    [1, 2],
    "a new chat in the same run continues the turn numbering"
  );
}

// ── 3. a tool-only turn still brackets its message ─────────────────────────
{
  const { middleware, ctx, of, beginTurn } = drive();
  middleware.onStart(ctx);
  beginTurn(0);
  middleware.onChunk(ctx, { type: "TOOL_CALL_START", toolCallId: "call-1", toolName: "read_file" });
  middleware.onChunk(ctx, { type: "TOOL_CALL_START", toolCallId: "call-2", toolName: "grep" });
  middleware.onChunk(ctx, { type: "RUN_FINISHED", finishReason: "tool_calls" });

  assert.equal(of("message:start").length, 1, "a tool-call message is still an assistant message");
  assert.equal(of("message:end")[0].payload.toolCalls, 2);
  assert.deepEqual(of("turn:end")[0].payload, { turnIndex: 1, finishReason: "tool_calls", toolCalls: 2 });
}

// ── 4. an aborted turn opens but never closes ──────────────────────────────
{
  const { middleware, ctx, of, beginTurn } = drive();
  middleware.onStart(ctx);
  beginTurn(0);
  middleware.onChunk(ctx, { type: "TEXT_MESSAGE_START", messageId: "m1" });
  middleware.onChunk(ctx, { type: "TEXT_MESSAGE_CONTENT", delta: "partial" });

  assert.equal(of("turn:start").length, 1, "the start that happened is not retracted");
  assert.equal(of("turn:end").length, 0, "an aborted turn is not reported as completed");
  assert.equal(of("message:end").length, 0, "and its message is not finalized");
}

// ── 5. a suspended turn (approval) closes exactly once ─────────────────────
{
  const { middleware, ctx, of, beginTurn } = drive();
  middleware.onStart(ctx);
  beginTurn(0);
  middleware.onChunk(ctx, { type: "TOOL_CALL_START", toolCallId: "c1", toolName: "run_command" });
  // The engine pipes the model's own RUN_FINISHED, then a second interrupt-shaped one for the pause.
  middleware.onChunk(ctx, { type: "RUN_FINISHED", finishReason: "tool_calls" });
  middleware.onChunk(ctx, { type: "RUN_FINISHED", finishReason: "tool_calls" });

  assert.equal(of("turn:end").length, 1, "a turn paused for approval must not report two ends");
  assert.equal(of("message:end").length, 1);
}

// ── 6. a retained first output is not re-reported by a retried attempt ─────
{
  const { middleware, ctx, of, beginTurn } = drive("turn-1");
  middleware.onStart(ctx);
  beginTurn(0);
  middleware.onChunk(ctx, { type: "TEXT_MESSAGE_START", messageId: "m1" });
  middleware.onChunk(ctx, { type: "TEXT_MESSAGE_CONTENT", delta: "first" });
  middleware.onChunk(ctx, { type: "RUN_FINISHED", finishReason: "stop" });

  // A restart-style retry re-enters the engine: onStart plus iteration 0 again, same user turn.
  middleware.onStart(ctx);
  beginTurn(0);
  middleware.onChunk(ctx, { type: "TEXT_MESSAGE_START", messageId: "m2" });
  middleware.onChunk(ctx, { type: "RUN_FINISHED", finishReason: "stop" });

  assert.deepEqual(
    of("message:start").map((e) => e.payload.firstOutput),
    [true, false],
    "firstOutput belongs to the user turn, not to one chat() attempt"
  );
}

console.log("extension turn events validation passed");
