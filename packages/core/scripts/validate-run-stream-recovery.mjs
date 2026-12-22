/* eslint-disable max-lines -- one recovery suite driving ONE fake stream/router fixture: the transient/transport detectors, the retry ladder (transient backoff, capability sanitize, reactive compact, max_tokens continuation), abort and empty-stream handling, epoch staleness, and the middleware stand-down for a replaced attempt. Every section inspects the same `runCalls` ledger from the same fake adapter, so splitting the file would duplicate that fixture and make the sections order-dependent. */

/**
 * Validates stream recovery orchestrator (runStreamWithRecovery + helpers).
 *
 * Run: pnpm --filter @codent/core run validate:run-stream-recovery
 */

import assert from "node:assert/strict";

import {
  AgentUIChannel,
  armCapabilityStrip,
  extractRetryAfterSeconds,
  isTransientRetryableError,
  createStatusMiddleware,
  createLifecycleMiddleware,
  retryDelayMs,
  runStreamWithRecovery,
  UsageTracker,
  tryCapabilitySanitizeRetry,
} from "../dist/dev.mjs";

// --- detectors ---

assert.equal(isTransientRetryableError(new Error("429 Too Many Requests")), true);
assert.equal(isTransientRetryableError(new Error("rate_limit_exceeded")), true);
assert.equal(isTransientRetryableError({ status: 429, message: "busy" }), true);
assert.equal(isTransientRetryableError(new Error("503 Service Unavailable")), true);
assert.equal(isTransientRetryableError(new Error("fetch failed")), true);
assert.equal(isTransientRetryableError(new Error("quota exceeded")), false);
assert.equal(isTransientRetryableError(new Error("insufficient_quota")), false);
assert.equal(isTransientRetryableError(new Error("invalid api key")), false);

// --- transport failures that arrive as the SDK's GENERIC sentinel ---------------
//
// The OpenAI SDK reports "the request never got a response" as the uninformative
// `Connection error.` and puts the actual cause on `error.cause`. That cause chain is
// dropped at the TanStack boundary (`toRunErrorPayload` keeps only `{ message, code }`,
// deliberately — it must not leak SDK state), so this predicate is the last place that can
// recognize the failure at all. These two assertions are the measured shapes: the first is
// literally what a run against an unreachable port produced, `code` included.

assert.equal(
  isTransientRetryableError({ message: "Connection error.", code: "undefined" }),
  true,
  "the SDK's generic connection sentinel is transient (code is stringified undefined)"
);
assert.equal(
  isTransientRetryableError(new Error("Connection error.")),
  true,
  "the bare Error form of the same sentinel is transient"
);

// A `cause`-only failure must still be caught — not by reading `cause` (it never reaches
// here), but because the SDK's own message for this case is the sentinel above.
assert.equal(
  isTransientRetryableError(Object.assign(new Error("Connection error."), { cause: new TypeError("fetch failed") })),
  true,
  "a cause-carrying connection error is matched on its message, not by walking cause"
);

// The undici / socket-level codes that survive as text when a provider passes them through.
for (const transport of [
  "ECONNREFUSED",
  "UND_ERR_SOCKET: other side closed",
  "socket hang up",
  "getaddrinfo ENOTFOUND upstream",
]) {
  assert.equal(isTransientRetryableError(new Error(transport)), true, `\`${transport}\` is transient`);
}

// A request that ran out of time is transient in every spelling providers actually use. The gap this
// pins down was measured: two real turns in a 9.5k-line log ended with `Stream error: Request timed
// out.` and no retry, because `timed out` matched nothing in the sentinel list (only the `ETIMEDOUT`
// code did, and the phrase is what arrives after TanStack drops the SDK error).
for (const timeout of [
  "Request timed out.",
  "upstream request timeout",
  "time out while waiting for headers",
  "context deadline exceeded",
  "ETIMEDOUT",
]) {
  assert.equal(isTransientRetryableError(new Error(timeout)), true, `\`${timeout}\` is transient`);
}
// A cancel is NOT a timeout: retrying one would resurrect a run somebody stopped.
assert.equal(isTransientRetryableError(new Error("Request aborted by the client")), false);
assert.equal(isTransientRetryableError(new Error("operation was cancelled")), false);

// The bare word "error" must NOT be swept up — a permanent rejection has to stay permanent,
// or a bad key turns into three pointless retries.
assert.equal(isTransientRetryableError(new Error("there was an error with your request")), false);
assert.equal(isTransientRetryableError(new Error("connection reset by peer is not a sentinel")), false);
assert.equal(isTransientRetryableError(new Error("billing hard limit reached")), false);

assert.equal(extractRetryAfterSeconds(new Error("please retry after 12 seconds")), 12);
assert.equal(extractRetryAfterSeconds({ retryAfter: 3, message: "429" }), 3);
assert.equal(extractRetryAfterSeconds(new Error("no hint")), undefined);

const delay0 = retryDelayMs(0);
assert.ok(delay0 >= 2000 && delay0 <= 2000 * 1.25);
assert.equal(retryDelayMs(0, 2), 2000);

// --- non-retryable RUN_ERROR still throws ---

async function* onlyRunError() {
  yield { type: "RUN_ERROR", message: "quota exceeded" };
}

let threw = false;
try {
  for await (const chunk of runStreamWithRecovery({
    managed: { parentId: "sub", run: makeRunCoordinatorStub(), usage: { hasCapability: () => true } },
    manager: {},
    getMessages: () => [],
    run: () => onlyRunError(),
  })) {
    assert.ok(chunk.type !== "RUN_ERROR");
  }
} catch (error) {
  threw = true;
  assert.equal(error instanceof Error ? error.message : String(error), "quota exceeded");
}
assert.equal(threw, true);

// --- the LADDER itself failing is terminal, not a second trip through it -------------------
//
// The old shape fell into the outer `catch`, which re-ran the ladder on the recovery error and made
// `handleReactiveCompact` fire twice. This fixture overflows, so the second trip is observable.
{
  async function* overflowRunError() {
    yield { type: "RUN_ERROR", message: "context length exceeded", code: "context_length_exceeded" };
  }
  const run = makeRunCoordinatorStub();
  let ladderCalls = 0;
  const managed = {
    parentId: undefined,
    run,
    usage: null,
    getUI: () => undefined,
    setError() {},
    setRetry() {},
    emitDiagnostic() {},
    emitEvent() {},
    async handleReactiveCompact() {
      ladderCalls += 1;
      const error = new Error("summarizer boom");
      error.code = "context_length_exceeded";
      throw error;
    },
  };
  const marksBefore = run.getRecoveringMarks();
  let thrown;
  try {
    for await (const chunk of runStreamWithRecovery({
      managed,
      manager: {},
      getMessages: () => [],
      run: () => overflowRunError(),
    })) {
      assert.ok(chunk.type !== "RUN_ERROR");
    }
  } catch (error) {
    thrown = error;
  }
  assert.match(String(thrown?.message), /summarizer boom/, "the ladder's own failure is what surfaces");
  assert.equal(ladderCalls, 1, "the ladder ran ONCE: its own failure is not fed back into it");
  assert.equal(run.getRecoveringMarks() - marksBefore, 1, "the attempt was marked as replaced before the throw");
}

// --- the PRODUCTION shape: a transient RUN_ERROR chunk retries instead of dying ---
//
// The case above proves a permanent failure still throws. This is its counterpart, and it
// is the shape that actually reaches recovery in production: TanStack reports a failed
// request as a `RUN_ERROR` *chunk* (not a throw), carrying only `{ message, code }` after
// `toRunErrorPayload` drops the SDK error. Before the network sentinel covered `Connection
// error.`, this run died — two real turns were lost to exactly this, one after 932s.

let sentinelAttempts = 0;
async function* sentinelThenOk() {
  sentinelAttempts += 1;
  if (sentinelAttempts === 1) {
    yield { type: "RUN_ERROR", message: "Connection error.", code: "undefined" };
    return;
  }
  yield { type: "TEXT_MESSAGE_CONTENT", delta: "recovered" };
  yield { type: "RUN_FINISHED", finishReason: "stop" };
}

const sentinelRun = makeRunCoordinatorStub();
const sentinelManaged = {
  parentId: "sub-agent",
  run: sentinelRun,
  usage: null,
  emitDiagnostic() {},
  getUI: () => undefined,
  setError() {},
  setRetry() {},
  emitEvent() {},
};

const sentinelOut = [];
for await (const chunk of runStreamWithRecovery({
  managed: sentinelManaged,
  manager: {},
  getMessages: () => [{ role: "user", content: "hi" }],
  run: () => sentinelThenOk(),
})) {
  sentinelOut.push(chunk.type);
}

assert.equal(sentinelAttempts, 2, "the connection sentinel triggered a retry rather than ending the run");
assert.deepEqual(sentinelOut, ["TEXT_MESSAGE_CONTENT", "RUN_FINISHED"], "the retried stream is forwarded");
assert.ok(
  sentinelRun.getRecoveringMarks() >= 1,
  "the replaced attempt is marked before the loop stops it (its terminal hook must not settle the run)"
);
assert.ok(
  sentinelRun.getRecoveringClears() >= 2,
  "the mark is cleared for each attempt (first + retry), so the retry's own hooks are live"
);

// --- 429 retries then succeeds (subagent-shaped managed; short Retry-After) ---

class RateLimitError extends Error {
  status = 429;
  retryAfter = 0.01;
  constructor() {
    super("429 Too Many Requests");
    this.name = "RateLimitError";
  }
}

let attempts = 0;
async function* flakyThenOk() {
  attempts += 1;
  if (attempts === 1) {
    throw new RateLimitError();
  }
  yield { type: "TEXT_MESSAGE_CONTENT", delta: "ok" };
  yield { type: "RUN_FINISHED", finishReason: "stop" };
}

const retryStates = [];
const retryEvents = [];

/** Minimal RunCoordinator surface the recovery loop + arm helper touch. */
function makeRunCoordinatorStub() {
  let drop = null;
  let continuation = false;
  let everArmed = false;
  // Recovery marks an attempt as "being replaced" before it stops the stream, so TanStack's
  // terminal hook (1.4.1+: onAbort for a stop at RUN_FINISHED, onError for one at RUN_ERROR) does
  // not settle an attempt the run continues. Cleared when the next attempt starts.
  let recoveringMarks = 0;
  let recoveringClears = 0;
  let recovering = false;
  return {
    markAttemptRecovering() {
      recovering = true;
      recoveringMarks += 1;
    },
    clearAttemptRecovering() {
      recovering = false;
      recoveringClears += 1;
    },
    getRecoveringMarks: () => recoveringMarks,
    getRecoveringClears: () => recoveringClears,
    isRecovering: () => recovering,
    // Same contract as `RunCoordinator`: the attempt-scoped clear leaves the TURN's multimodal drop
    // set alone (the pump clears that at its own boundary). Clearing `drop` here would resurrect the
    // per-phase re-send the split fixed.
    resetWireOverride() {
      continuation = false;
    },
    getMaxOutputTokensOverride: () => undefined,
    setMaxOutputTokensOverride: () => {},
    getWireDropPartTypes: () => drop,
    setWireDropPartTypes: (next) => {
      drop = next;
    },
    isWireContinuationArmed: () => continuation,
    setWireContinuationArmed: (next) => {
      continuation = next;
      if (next) everArmed = true;
    },
    wasEverArmed: () => everArmed,
  };
}

// The recovery loop used to write its own `log.debug` rows beside `agent:retry`; the port is gone
// (a regression now throws on the stub instead of being captured here), so there is nothing to probe.

const managed = {
  parentId: "sub-agent",
  run: makeRunCoordinatorStub(),
  usage: null,
  getUI: () => undefined,
  setError() {},
  setRetry(state) {
    retryStates.push(state);
  },
  emitDiagnostic() {},
  emitEvent(type, payload) {
    if (type === "agent:retry") retryEvents.push(payload);
  },
};
const msgs = [{ role: "user", content: "hi" }];

// --- capability strip is armed on the RUN, not by editing the messages handed in ---
//
// `compaction` rebuilds every wire call from the channel and discards
// `config.messages`, so a strip applied to the array passed to `run()` reaches the
// first call only. `armCapabilityStrip` stores the drop set on the run instead, and
// `wire-recovery` applies it after the projection (see validate-wire-override-reaches-adapter).

const stripRun = makeRunCoordinatorStub();
const stripManaged = {
  parentId: "sub-agent",
  run: stripRun,
  getUI: () => undefined,
  usage: { hasCapability: (cap) => cap !== "vision" },
  emitDiagnostic() {},
};
assert.equal(armCapabilityStrip(stripManaged), true, "a model without vision arms a strip");
assert.deepEqual([...stripRun.getWireDropPartTypes()], ["image"], "only the unsupported modality is dropped");

const fullRun = makeRunCoordinatorStub();
assert.equal(
  armCapabilityStrip({
    parentId: undefined,
    run: fullRun,
    usage: { hasCapability: () => true },
    emitDiagnostic() {},
  }),
  false,
  "a fully capable model arms no strip"
);
assert.equal(fullRun.getWireDropPartTypes(), null, "no drop set is stored when nothing is unsupported");

// --- the widened, one-shot retry after a multimodal rejection ------------------
//
// The declared capabilities are a prediction. When the endpoint rejects a part anyway, the run
// widens to every modality for ONE retry — and the one-shot guard is what keeps a persistently
// failing request from retrying forever. Nothing exercised this function before, so its four
// observable effects are asserted here: the return value, the widened set, the cleared error, and
// the diagnostic.

const widenRun = makeRunCoordinatorStub();
const widenErrors = [];
const widenDiagnostics = [];
const widenManaged = {
  parentId: undefined,
  run: widenRun,
  usage: { hasCapability: () => true },
  setError: (value) => widenErrors.push(value),
  emitDiagnostic: (category, message) => widenDiagnostics.push({ category, message }),
};

assert.equal(
  tryCapabilitySanitizeRetry(widenManaged, new Error("network timeout"), false),
  false,
  "an unrelated error does not widen the strip"
);
assert.equal(widenRun.getWireDropPartTypes(), null, "no drop set for an unrelated error");
assert.deepEqual(widenErrors, [], "nothing is cleared when nothing is retried");

assert.equal(
  tryCapabilitySanitizeRetry(widenManaged, new Error("unknown variant `image_url`, expected `text`"), false),
  true,
  "a multimodal rejection widens the strip"
);
assert.deepEqual(
  [...widenRun.getWireDropPartTypes()].sort(),
  ["audio", "document", "image", "video"],
  "the widened set drops every modality, not just the predicted one"
);
assert.deepEqual(widenErrors, [""], "the stale error is cleared, so the retry does not surface as a failure");
assert.equal(widenDiagnostics.length, 1, "the widening is reported once");
assert.equal(widenDiagnostics[0].category, "capability");

assert.equal(
  tryCapabilitySanitizeRetry(widenManaged, new Error("unknown variant `image_url`, expected `text`"), true),
  false,
  "the widened retry is one-shot: an attempted strip does not retry again"
);

const out = [];
const marksBeforeRetry = managed.run.getRecoveringMarks();
for await (const chunk of runStreamWithRecovery({
  managed,
  manager: {},
  getMessages: () => msgs,
  run: () => flakyThenOk(),
})) {
  out.push(chunk.type);
}
assert.equal(attempts, 2);
assert.deepEqual(out, ["TEXT_MESSAGE_CONTENT", "RUN_FINISHED"]);

// Retry visibility: one recorded retry, cleared once the stream recovers
assert.equal(retryStates.length, 2, "retry set on failure + cleared on recovery");
assert.equal(retryStates[0].attempt, 1);
assert.equal(retryStates[0].maxAttempts >= 1, true);
assert.equal(retryStates[0].strategy, "transient");
assert.match(retryStates[0].error, /429/);
assert.equal(typeof retryStates[0].delayMs, "number");
assert.equal(retryStates[1], null);
assert.equal(retryEvents.length, 1);
assert.equal(retryEvents[0].strategy, "transient");
assert.equal(retryEvents[0].attempt, 1);
// `flakyThenOk` THROWS on the first attempt — the retry path that used to be the only one missing
// the "attempt is being replaced" mark. TanStack runs the attempt's terminal hook while the
// iterator unwinds (onError/onFinish), so without it the status middleware settled the retried
// failure as the run's verdict before the retry started.
assert.ok(managed.run.getRecoveringMarks() > marksBeforeRetry, "a retried THROW marks its attempt as replaced");
// ONE retry = ONE row. The loop used to write a "Transient provider error — retrying" debug row and
// a "Backoff before retry" row (with a pre-increment `attempt`, contradicting the "1/3" beside it)
// on top of the `agent:retry` event — three lines for one fact, one of them self-contradictory.
// `agent:retry` is the only writer of that fact: the stub above has no `log` port to write to.

// --- the SDK-normalized `retryAfterMs` on a RUN_ERROR drives the backoff --------
//
// @tanstack/ai 0.67+ resolves `retry-after` / `retry-after-ms` / an HTTP date into
// `retryAfterMs` on the RUN_ERROR (and mirrors it to `metadata.tanstack.retryAfterMs`).
// The loop must prefer that over its own header/message scraping — `extractRetryAfterSeconds`
// stays the fallback for a thrown error that never became a RUN_ERROR.

let msAttempts = 0;
async function* retryAfterMsThenOk() {
  msAttempts += 1;
  if (msAttempts === 1) {
    yield {
      type: "RUN_ERROR",
      message: "429 Too Many Requests",
      error: { message: "429 Too Many Requests" },
      retryAfterMs: 20,
    };
    return;
  }
  yield { type: "TEXT_MESSAGE_CONTENT", delta: "ok" };
  yield { type: "RUN_FINISHED", finishReason: "stop" };
}

const msRetryStates = [];
const msManaged = {
  parentId: "sub-agent",
  run: makeRunCoordinatorStub(),
  usage: null,
  emitDiagnostic() {},
  getUI: () => undefined,
  setError() {},
  setRetry(state) {
    msRetryStates.push(state);
  },
  emitEvent() {},
};

const msOut = [];
for await (const chunk of runStreamWithRecovery({
  managed: msManaged,
  manager: {},
  getMessages: () => msgs,
  run: () => retryAfterMsThenOk(),
})) {
  msOut.push(chunk.type);
}
assert.equal(msAttempts, 2, "a RUN_ERROR carrying retryAfterMs is retried");
assert.deepEqual(msOut, ["TEXT_MESSAGE_CONTENT", "RUN_FINISHED"], "the retried stream is forwarded");
assert.equal(
  msRetryStates[0].retryAfterSeconds,
  0.02,
  "the provider retryAfterMs (20ms) drives the backoff, not header/message scraping"
);
assert.equal(msRetryStates[0].delayMs, 20, "the recorded delay matches the provider hint");

// --- subagent restart-style retry resets attempt-scoped UI, keeps its history ------
//
// A restart retry re-projects its wire from the channel (`compaction.onConfig`), so the channel IS
// the progress the retry resumes from. This seeds what a mid-exploration network drop leaves behind
// (prompt + the tool call already made) and asserts the retry still has it: wiping that history was
// subagent-only, which is exactly why a `task` restarted from its prompt.
class CountingChannel extends AgentUIChannel {
  resetCalls = 0;
  resetRetryUiState() {
    this.resetCalls += 1;
    super.resetRetryUiState();
  }
}

const subChannel = new CountingChannel({
  initialMessages: [
    {
      id: "sub-prompt",
      role: "user",
      parts: [{ type: "text", content: "find the test framework" }],
      createdAt: new Date(),
    },
    {
      id: "sub-progress",
      role: "assistant",
      parts: [{ type: "tool-call", id: "tc-1", name: "grep", arguments: '{"pattern":"vitest"}' }],
      createdAt: new Date(),
    },
  ],
});

attempts = 0;
let recoveryRetryCalls = 0;
let lastError = "stale";
const subManaged = {
  parentId: "parent-1",
  run: makeRunCoordinatorStub(),
  usage: null,
  emitDiagnostic() {},
  setError(error) {
    lastError = error;
  },
  getUI: () => subChannel,
  statusController: {
    onRecoveryRetry() {
      recoveryRetryCalls += 1;
    },
  },
};

const subOut = [];
for await (const chunk of runStreamWithRecovery({
  managed: subManaged,
  manager: {},
  getMessages: () => subChannel.getMessages(),
  run: () => flakyThenOk(),
})) {
  subOut.push(chunk.type);
}
assert.equal(attempts, 2);
assert.equal(subChannel.resetCalls, 1, "subagent resets attempt-scoped UI before the restart retry");
assert.equal(subChannel.getMessages().length, 2, "…without discarding the exploration the retry resumes from");
assert.ok(
  subChannel.getMessages().some((m) => m.parts.some((p) => p.type === "tool-call" && p.id === "tc-1")),
  "the tool call the dead attempt already made is still in the channel"
);
assert.equal(recoveryRetryCalls, 1, "subagent should clear error status before backoff");
assert.equal(lastError, "");
assert.deepEqual(subOut, ["TEXT_MESSAGE_CONTENT", "RUN_FINISHED"]);

// --- the root takes the SAME attempt-scoped reset: no profile asymmetry -----------
//
// The reset drops the failed attempt's trailing TEXT-ONLY row, so on the root it changes the wire
// exactly as it does for a subagent — the tool-bearing row below survives, which is the part that
// must not differ by profile. This assertion pins the unification: the subagent-only branch is what
// made a `task` restart while the root resumed, and a gate that only covered the subagent side would
// let it come back unnoticed.
attempts = 0;
recoveryRetryCalls = 0;
const rootChannel = new CountingChannel({
  initialMessages: [
    {
      id: "root-prompt",
      role: "user",
      parts: [{ type: "text", content: "check the repo" }],
      createdAt: new Date(),
    },
    {
      id: "root-progress",
      role: "assistant",
      parts: [{ type: "tool-call", id: "tc-root", name: "grep", arguments: '{"pattern":"x"}' }],
      createdAt: new Date(),
    },
  ],
});
const rootManaged = {
  run: makeRunCoordinatorStub(),
  usage: null,
  emitDiagnostic() {},
  setError() {},
  getUI: () => rootChannel,
  statusController: {
    onRecoveryRetry() {
      recoveryRetryCalls += 1;
    },
  },
};

for await (const chunk of runStreamWithRecovery({
  managed: rootManaged,
  manager: {},
  getMessages: () => rootChannel.getMessages(),
  run: () => flakyThenOk(),
})) {
  void chunk;
}
assert.equal(attempts, 2);
assert.equal(rootChannel.resetCalls, 1, "the root gets the same attempt-scoped reset as a subagent");
assert.equal(rootChannel.getMessages().length, 2, "and keeps its history too");
assert.equal(recoveryRetryCalls, 1, "root still clears error status via onRecoveryRetry");

// --- a session switch during the failed attempt SUPPRESSES the UI reset ------------
//
// The reset deletes the failed attempt's trailing text row. A recovery step can await (the
// reactive-compact summarizer takes seconds), and a switch can commit inside that window: the channel
// then belongs to a NEW transcript, whose own last row must not be deleted (nor its id suppressed).
// The guard is the session generation captured when the run started.
{
  const switchedChannel = new CountingChannel({
    initialMessages: [
      {
        id: "switched-prompt",
        role: "user",
        parts: [{ type: "text", content: "check the repo" }],
        createdAt: new Date(),
      },
    ],
  });
  let switchedAttempts = 0;
  const switchedManaged = {
    run: makeRunCoordinatorStub(),
    usage: null,
    emitDiagnostic() {},
    setError() {},
    setRetry() {},
    emitEvent() {},
    getUI: () => switchedChannel,
    statusController: { onRecoveryRetry() {} },
  };
  const switchedStream = async function* () {
    switchedAttempts += 1;
    if (switchedAttempts === 1) {
      // A session switch commits while this attempt is failing.
      switchedChannel.advanceSessionGeneration();
      throw new RateLimitError();
    }
    yield { type: "TEXT_MESSAGE_CONTENT", delta: "ok" };
    yield { type: "RUN_FINISHED", finishReason: "stop" };
  };
  for await (const chunk of runStreamWithRecovery({
    managed: switchedManaged,
    manager: {},
    getMessages: () => switchedChannel.getMessages(),
    run: () => switchedStream(),
  })) {
    void chunk;
  }
  assert.equal(switchedAttempts, 2, "the retry still happens");
  assert.equal(
    switchedChannel.resetCalls,
    0,
    "a retry whose transcript was replaced does not reset (or delete from) the new session"
  );
}

// --- abort during retry backoff returns promptly and does not retry ---

class SlowRateLimit extends Error {
  status = 429;
  retryAfter = 5; // 5s backoff — far longer than the abort below
  constructor() {
    super("429 slow");
  }
}

let abortAttempts = 0;
// eslint-disable-next-line require-yield
async function* alwaysRateLimited() {
  abortAttempts += 1;
  throw new SlowRateLimit();
}

const abortManaged = {
  run: makeRunCoordinatorStub(),
  usage: null,
  emitDiagnostic() {},
  setError() {},
  setRetry() {},
  emitEvent() {},
  getUI: () => undefined,
  statusController: { onRecoveryRetry() {} },
};

const controller = new AbortController();
setTimeout(() => controller.abort(), 30);
const startedAbort = Date.now();
let abortChunks = 0;
for await (const chunk of runStreamWithRecovery({
  managed: abortManaged,
  manager: {},
  getMessages: () => msgs,
  run: () => alwaysRateLimited(),
  signal: controller.signal,
})) {
  void chunk;
  abortChunks += 1;
}
const abortElapsed = Date.now() - startedAbort;
assert.equal(abortAttempts, 1, "no retry stream is started after abort during backoff");
assert.equal(abortChunks, 0);
assert.ok(abortElapsed < 1000, `abort returns promptly, took ${abortElapsed}ms`);

// --- aborting during backoff must clear the surfaced retry ---
//
// The early returns in the recovery loop exit without a terminal status change, so
// nothing else unwinds the `AgentRetryState` recorded for the attempt that just ended:
// `clearRetryOnNextChunk` never fires and `setStatus`'s terminal branch never runs.
// A host still rendering that snapshot would keep showing "Retrying (1/3) …".

{
  const seenRetryStates = [];
  const abortClearManaged = {
    run: makeRunCoordinatorStub(),
    usage: null,
    emitDiagnostic() {},
    setError() {},
    setRetry(state) {
      seenRetryStates.push(state);
    },
    emitEvent() {},
    // Deliberately no terminal setStatus: models a host that keeps rendering the
    // live snapshot after the run is torn down.
    statusController: { onRecoveryRetry() {} },
  };

  const clearController = new AbortController();
  setTimeout(() => clearController.abort(), 30);
  for await (const chunk of runStreamWithRecovery({
    managed: abortClearManaged,
    manager: {},
    getMessages: () => msgs,
    run: () => alwaysRateLimited(),
    signal: clearController.signal,
  })) {
    void chunk;
  }

  assert.ok(seenRetryStates.length >= 2, "the retry is recorded, then unwound");
  assert.equal(seenRetryStates.at(-1), null, "an abort during backoff must clear the surfaced retry state");
}

// --- truncation continuations stay within their own cap and never report over-budget ---

{
  const truncationRetries = [];
  let truncationAttempts = 0;
  const escalations = [];
  const truncationRun = makeRunCoordinatorStub();
  const truncationManaged = {
    run: {
      ...truncationRun,
      setMaxOutputTokensOverride(max) {
        escalations.push(max);
      },
    },
    usage: null,
    emitDiagnostic() {},
    setError() {},
    setRetry(state) {
      if (state) truncationRetries.push(state);
    },
    emitEvent() {},
    statusController: { onRecoveryRetry() {} },
  };

  async function* alwaysTruncated() {
    truncationAttempts += 1;
    yield { type: "TEXT_MESSAGE_CONTENT", delta: "partial" };
    yield { type: "RUN_FINISHED", finishReason: "length" };
  }

  // 1 escalation + MAX_TRUNCATION_CONTINUATIONS continuations each record a retry,
  // then one final stream reveals the budget is exhausted (that one arms nothing).
  // The loop can only learn the budget is exhausted by running the next stream, so
  // exactly one more model call happens than "useful" budget units.
  const truncationChunks = [];
  for await (const chunk of runStreamWithRecovery({
    managed: truncationManaged,
    manager: {},
    getMessages: () => msgs,
    run: () => alwaysTruncated(),
    runner: {},
  })) {
    truncationChunks.push(chunk);
  }

  // Only the four attempts that will be REPLACED are marked recovering; the final exhausted
  // truncation is the real terminal response and must settle normally (onFinish / llm:response).
  assert.equal(
    truncationRun.getRecoveringMarks(),
    4,
    "only the replaced truncation attempts are marked recovering, not the exhausted final one"
  );
  assert.equal(truncationRun.isRecovering(), false, "the exhausted final attempt leaves terminal hooks live");
  assert.equal(
    truncationChunks.filter((chunk) => chunk.type === "RUN_FINISHED" && chunk.finishReason === "length").length,
    1,
    "the exhausted truncation yields its terminal RUN_FINISHED chunk once"
  );
  assert.equal(escalations.length, 1, "max_tokens is escalated exactly once");
  assert.equal(truncationAttempts, 5, "1 escalation + 3 continuations + 1 exhaust probe");
  assert.equal(truncationRetries.length, 4, "the escalation plus 3 continuations are reported");
  assert.equal(
    truncationRun.wasEverArmed(),
    true,
    "the continuation prompt was armed at least once (the assertion below is not vacuous)"
  );
  assert.equal(
    truncationRun.isWireContinuationArmed(),
    false,
    "the continuation prompt is one-shot per attempt, not re-injected into later tool iterations"
  );
  for (const state of truncationRetries) {
    assert.equal(
      state.attempt <= state.maxAttempts,
      true,
      `truncation retry attempt ${state.attempt} must not exceed ${state.maxAttempts}`
    );
    assert.equal(state.strategy, "max_tokens");
  }
}

// --- a truncated run still has its full transient backoff available ---
//
// Continuations used to consume the shared `MAX_RECOVERY_ATTEMPTS` budget, so a run
// that truncated a few times then hit a 429 was denied its only backoff.

{
  const mixedRetries = [];
  let mixedAttempts = 0;
  const mixedManaged = {
    run: makeRunCoordinatorStub(),
    usage: null,
    emitDiagnostic() {},
    setError() {},
    setRetry(state) {
      if (state) mixedRetries.push(state);
    },
    emitEvent() {},
    statusController: { onRecoveryRetry() {} },
  };

  // Truncate once, then 429 once, then succeed.
  async function* truncateThenRateLimit() {
    mixedAttempts += 1;
    if (mixedAttempts === 1) {
      yield { type: "TEXT_MESSAGE_CONTENT", delta: "partial" };
      yield { type: "RUN_FINISHED", finishReason: "length" };
      return;
    }
    if (mixedAttempts === 2) throw new RateLimitError();
    yield { type: "TEXT_MESSAGE_CONTENT", delta: "ok" };
    yield { type: "RUN_FINISHED", finishReason: "stop" };
  }

  const mixedOut = [];
  for await (const chunk of runStreamWithRecovery({
    managed: mixedManaged,
    manager: {},
    getMessages: () => msgs,
    run: () => truncateThenRateLimit(),
    runner: {},
  })) {
    mixedOut.push(chunk.type);
  }

  assert.equal(mixedAttempts, 3, "truncation → 429 → success all ran");
  assert.deepEqual(mixedOut, ["TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_CONTENT", "RUN_FINISHED"]);
  assert.deepEqual(
    mixedRetries.map((state) => state.strategy),
    ["max_tokens", "transient"],
    "the 429 still gets its backoff after a truncation continuation"
  );
  assert.equal(mixedRetries[1].attempt, 1, "the transient budget starts fresh, not depleted by truncation");
}

// --- native-tool fallback is a deterministic wire fix, not a recovery budget item ---
//
// Even after the shared retry budget was exhausted by transient failures, an
// `unsupported_tool_type` rejection must still flip the wire to the function tool (otherwise the
// deterministic fix is lost and the run dies on a wire format this build already knows how to fix).
{
  const fallbackRetries = [];
  let fallbackAttempts = 0;
  let nativeAllowed = true;
  let markedUnsupported = 0;
  const fallbackRun = makeRunCoordinatorStub();
  const fallbackManaged = {
    run: fallbackRun,
    usage: null,
    tools: { computer_action: { metadata: { __kind: "computer_use" } } },
    getUI: () => undefined,
    getPolicyFacts: () => ({
      profile: "root",
      unavailableTools: new Set(),
      toolAvailability: { restrictsMutations: false },
    }),
    canUseNativeComputerUse: () => nativeAllowed,
    markNativeComputerUseUnsupported() {
      markedUnsupported += 1;
      nativeAllowed = false;
    },
    invalidateRunner() {},
    emitDiagnostic() {},
    setError() {},
    setRetry(state) {
      if (state) fallbackRetries.push(state);
    },
    emitEvent() {},
    statusController: { onRecoveryRetry() {} },
  };

  async function* exhaustThenFallback() {
    fallbackAttempts += 1;
    if (fallbackAttempts <= 3) throw new RateLimitError();
    if (fallbackAttempts === 4) {
      yield { type: "RUN_ERROR", message: "unsupported_tool_type: computer", code: "unsupported_tool_type" };
      return;
    }
    yield { type: "TEXT_MESSAGE_CONTENT", delta: "ok" };
    yield { type: "RUN_FINISHED", finishReason: "stop" };
  }

  const fallbackOut = [];
  for await (const chunk of runStreamWithRecovery({
    managed: fallbackManaged,
    manager: {},
    getMessages: () => msgs,
    run: () => exhaustThenFallback(),
  })) {
    fallbackOut.push(chunk.type);
  }

  assert.equal(fallbackAttempts, 5, "3 transient retries + tool fallback + success all ran");
  assert.equal(markedUnsupported, 1, "the fallback marked native computer use unsupported once");
  assert.equal(
    fallbackRetries.at(-1).strategy,
    "tool_fallback",
    "tool_fallback runs even after the shared transient budget is exhausted"
  );
  assert.equal(fallbackRetries.at(-1).attempt, 1, "tool_fallback reports its own one-shot attempt");
  assert.equal(fallbackRetries.at(-1).maxAttempts, 1);
  assert.deepEqual(fallbackOut, ["TEXT_MESSAGE_CONTENT", "RUN_FINISHED"]);
}

// --- already-aborted signal never starts a stream ---

const preAborted = new AbortController();
preAborted.abort();
let preAttempts = 0;
for await (const chunk of runStreamWithRecovery({
  managed: abortManaged,
  manager: {},
  getMessages: () => msgs,
  run: () => {
    preAttempts += 1;
    return onlyRunError();
  },
  signal: preAborted.signal,
})) {
  void chunk;
}
assert.equal(preAttempts, 0, "no stream starts when the signal is already aborted");

// --- the status middleware stands down for a replaced attempt -----------------
//
// The recovery loop stops the stream itself on `finishReason: "length"`. TanStack >= 1.4.1 runs a
// terminal hook for that stop; the flag is what keeps an attempt the run continues from settling it
// as aborted/finished. This is the middleware half of that contract (the loop half is asserted above).
//
// `onError` is NOT part of it any more: the failure verdict belongs to the pump (`runManagedSpan` /
// `run-subagent`), because the engine's error hook runs while the iterator unwinds — earlier than the
// loop's retry decision — so it could not know an attempt was about to be replaced. See
// `validate-status-middleware`.
{
  const make = (recovering) => {
    const calls = [];
    const middleware = createStatusMiddleware({
      status: {
        onRunStart: () => calls.push("start"),
        onStreamChunk: () => {},
        onRunFinish: () => calls.push("finish"),
        onRunAbort: () => calls.push("abort"),
        onRunError: () => calls.push("error"),
        syncApprovals: () => {},
      },
      getRunToken: () => null,
      isAttemptRecovering: () => recovering,
    });
    const ctx = {};
    middleware.onStart(ctx);
    middleware.onAbort(ctx);
    middleware.onFinish(ctx, { finishReason: "length" });
    return calls;
  };

  const replaced = make(true);
  assert.ok(
    !replaced.includes("abort") && !replaced.includes("finish"),
    "an attempt being retried/continued must not settle the run's status (onAbort/onFinish)"
  );
  const live = make(false);
  assert.ok(
    live.includes("abort") && live.includes("finish"),
    "a genuinely stopped attempt still settles (the guard is not over-tightened)"
  );
  assert.equal(
    createStatusMiddleware({ status: { onRunError: () => {}, syncApprovals: () => {} } }).onError,
    undefined,
    "the failure verdict never comes from the engine's terminal hook"
  );
}

// The same flag keeps `llm:response` (ONE request per row) off the replaced attempt: 1.4.0 emitted
// no row for a break, and the continuation reports its own call.
{
  const make = (recovering) => {
    const events = [];
    const middleware = createLifecycleMiddleware({
      usage: new UsageTracker(),
      getPricing: () => null,
      emitEvent: (type) => events.push(type),
      isAttemptRecovering: () => recovering,
    });
    const ctx = { model: "fake-model", iteration: 0, messages: [], toolNames: [] };
    middleware.onStart(ctx);
    middleware.onIteration(ctx, { iteration: 0 });
    middleware.onFinish(ctx, { finishReason: "length" });
    return events;
  };
  assert.ok(!make(true).includes("llm:response"), "a replaced attempt emits no llm:response row");
  assert.ok(make(false).includes("llm:response"), "a normal finish still does");
}

console.log("run-stream-recovery validation passed");
