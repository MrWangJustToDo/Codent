/* eslint-disable max-lines -- One exhaustive table: every telemetry event's log level/category/
   formatter plus the projection suppressions. Splitting it would let a new event land without a
   decision, which is exactly what the exhaustive typing prevents. */
/**
 * Default event → AgentLog mapping for {@link bridgeTelemetryToAgentLog}.
 */

import { utf8ByteLength } from "../../utils/bytes.js";

import { readEventPayload as p, redactedPreview } from "./payload.js";

import type { TelemetryEventType } from "../../runtime-types/agent-events.js";
import type { AgentEvent, AgentEventType } from "../agent-event-bus";
import type { LogCategory, LogLevel } from "../agent-log/types.js";
import type { SubagentStopReason } from "../subagent/subagent-stop-reason.js";

/**
 * Append the parent `task` call binding so a subagent line is attributable to its call.
 *
 * Without it, two children of the same `task` call (a discarded eager one and the real
 * one) read as two unrelated subagents, and the pairing has to be reconstructed by
 * timestamp. Omitted when the subagent has no task binding (an internal worker).
 */
function taskBindingSuffix(payload: Record<string, unknown>): string {
  const id = payload.parentTaskToolCallId;
  return typeof id === "string" && id.length > 0 ? ` [task ${id}]` : "";
}

/** Compact `name (id)` list for a diagnostic tool-call set; ids are kept so rows join with tool events. */
function toolRefNames(value: unknown): string {
  if (!Array.isArray(value)) return "";
  return value
    .map((ref) => {
      if (!ref || typeof ref !== "object") return "";
      const record = ref as { id?: unknown; name?: unknown };
      const name = typeof record.name === "string" && record.name ? record.name : undefined;
      const id = typeof record.id === "string" && record.id ? record.id : undefined;
      if (name && id) return `${name} (${id})`;
      return name ?? id ?? "";
    })
    .filter(Boolean)
    .join(", ");
}

/**
 * One row per (agent, pattern, event, kind, cause) per window for contained handler failures.
 *
 * The bus reports every occurrence — that is a fact, and observers count it — but a broken observer
 * on a high-frequency projection event (`session:messages` is emitted per streamed delta) used to
 * write a `warn` row per frame and rotate the real timeline away at the sink's rotation cap. The
 * suppression is stateful because the rule is per event INSTANCE; the map holds one entry per
 * failing handler (~a few dozen at worst) and is reset if a pathological producer grows it.
 *
 * `cause` is part of the key: the same handler can throw once and time out later, and a timeout is
 * the more serious verdict — collapsing them would hide it as "already reported".
 */
const handlerFailureReportedAt = new Map<string, number>();
const HANDLER_FAILURE_REPORT_WINDOW_MS = 60_000;
const MAX_TRACKED_HANDLER_FAILURES = 100;

function suppressRepeatedHandlerFailure(event: AgentEvent): boolean {
  const d = p(event);
  const key = `${event.agentId ?? ""}\0${String(d.pattern ?? "")}\0${String(d.event ?? "")}\0${String(d.kind ?? "")}\0${String(d.cause ?? "")}`;
  const now = Date.now();
  const last = handlerFailureReportedAt.get(key);
  if (last !== undefined) {
    // A Map does NOT move an existing key on `set`, so the "oldest" entry was the one FIRST seen,
    // not the one least recently reported — it could be the hot handler currently being suppressed.
    // Re-insert so insertion order tracks recency.
    handlerFailureReportedAt.delete(key);
    if (now - last < HANDLER_FAILURE_REPORT_WINDOW_MS) {
      handlerFailureReportedAt.set(key, last);
      return true;
    }
  }
  // Evict the OLDEST window, not the whole table. `clear()` re-armed every currently-failing
  // handler at once, so a high-frequency broken observer wrote a fresh `warn` burst exactly when
  // suppression mattered most. Map preserves insertion order, so the first key is the oldest.
  if (handlerFailureReportedAt.size >= MAX_TRACKED_HANDLER_FAILURES) {
    const oldest = handlerFailureReportedAt.keys().next();
    if (!oldest.done) handlerFailureReportedAt.delete(oldest.value);
  }
  handlerFailureReportedAt.set(key, now);
  return false;
}

export interface EventLogRule {
  /**
   * Static level, or a per-instance resolver when the same event type can be a success or a
   * failure (a side query that is about to retry in the other mode is not a final failure).
   */
  level: LogLevel | ((event: AgentEvent) => LogLevel);
  category: LogCategory;
  formatMessage: (event: AgentEvent) => string;
  /**
   * Conditional suppression for THIS event instance.
   *
   * The suppression cell is static per event type; some facts are only worth a row in one variant. The
   * canonical case is an approval the agent answered itself: in auto/plan-execution mode nobody was
   * asked, so the request/resolve pair is machinery (the `agent:tool-*` rows already carry the call)
   * and recording it made 22% of a real session's log. The predicate lives with the rule — NOT at
   * the emit site — because an emitter must always emit and the policy decides what is recorded.
   */
  suppress?: (event: AgentEvent) => boolean;
  /**
   * Structured `data` for the entry, when the generic payload summary is the wrong shape.
   *
   * `summarizePayload` encodes every object/array as `<key>Bytes` + a 200-char `<key>Preview`. That is
   * the right default for opaque provider bodies, but for a payload whose arrays are already NAMED in
   * the message it duplicates the same information at ~1.5-2KB per row. This hook lets the policy
   * decide what a row records, the same way it decides level/category/suppression. Values must stay
   * log-safe (scalars or short strings) — the seam bounds nothing but the message.
   */
  data?: (event: AgentEvent) => Record<string, unknown>;
}

/**
 * Marker for an event whose rows are written by a dedicated handler
 * (`event-log-specialized.ts`) rather than by a `formatMessage` rule.
 *
 * Distinct from `false`: `false` means "this event is never logged", while this means "logged, but
 * the generic one-row formatter does not apply". Those seven rows used to be `false`, which was
 * never read — the bridge dispatched to its own `switch` first — so they documented the opposite of
 * the behavior.
 */
export const SPECIALIZED_EVENT_LOG = "specialized" as const;

/** A table cell: a generic rule, a dedicated-handler marker, or an explicit suppression. */
export type EventLogRuleEntry = EventLogRule | typeof SPECIALIZED_EVENT_LOG | false;

/**
 * Human wording for a stopped subagent, keyed by why it stopped.
 *
 * A cancel is not a failure (`subagent:error` is reused for it), and the three ways a
 * run can stop are not the same event: the user cancelled it, the parent's run was
 * discarded, or the parent agent stopped. The log used to print the user-cancel wording
 * for all three, which is how a discarded run's orphan came to be recorded as something
 * the operator never did.
 */
const SUBAGENT_STOP_WORDING: Record<SubagentStopReason, string> = {
  user: "Subagent cancelled",
  "parent-run": "Subagent stopped (parent run moved on)",
  "parent-stop": "Subagent stopped (parent agent stopped)",
  unknown: "Subagent aborted (no reason recorded)",
};

/**
 * Telemetry-only mapping. Typed against the payload map so every telemetry
 * event still requires an entry (compile-checked) while session-projection
 * events (e.g. `agent:state`) stay out of the log stream.
 */
const TELEMETRY_EVENT_LOG_RULES: Record<TelemetryEventType, EventLogRuleEntry> = {
  // ============================================================================
  // Session lifecycle
  // ============================================================================
  "session:start": {
    level: "info",
    category: "system",
    formatMessage: (event) => `Session started (cwd: ${p(event).cwd ?? "unknown"})`,
  },
  // A mid-process switch to a brand-new on-disk session (`session.new` / `/new`). Distinct from
  // `session:start`, which announces that *a* session started (process bootstrap, or one created by
  // the host); without this entry the new session gets no header row at all, because the new id is only
  // written on first save — after which `/new` may leave the process before any persist.
  "session:new": {
    level: "info",
    category: "system",
    formatMessage: (event) => `Session started (new)${p(event).sessionId ? `: ${p(event).sessionId}` : ""}`,
  },
  "session:doc": {
    level: "info",
    category: "system",
    formatMessage: (event) => (p(event).message as string) ?? "Agent documentation loaded",
  },
  "session:skill": {
    // `info`, not `debug`: this is the ONE row for "skills loaded". Built-in extensions used to
    // write their own `ctx.logger.info("Skills extension activated …")` copy, so at
    // `AGENT_LOG_LEVEL=info` the canonical row disappeared while the duplicate survived —
    // exactly backwards from "the policy table decides what is recorded".
    level: "info",
    category: "skill",
    formatMessage: (event) => `Loaded ${p(event).count ?? 0} skills`,
  },
  "session:mcp": SPECIALIZED_EVENT_LOG,
  "session:memory": {
    level: "info",
    category: "memory",
    formatMessage: (event) => {
      const memoryCount = p(event).memoryCount;
      const count = typeof memoryCount === "number" ? memoryCount : 0;
      return count > 0 ? `Memory initialized (${count} memories)` : "Memory initialized (empty)";
    },
  },
  "session:restore": {
    level: "info",
    category: "system",
    formatMessage: (event) => {
      const d = p(event);
      const missing =
        typeof d.mediaMissing === "number" && d.mediaMissing > 0 ? `, ${d.mediaMissing} media missing` : "";
      // The restore suppresses `model:change` / `mode:change` (its envelope still names the
      // departure), so this row is the durable record of the adopted identity.
      const model =
        typeof d.model === "string" ? `, model ${d.model}${d.modelFallback === true ? " (fallback)" : ""}` : "";
      const effort = typeof d.reasoningEffort === "string" && d.reasoningEffort ? `, effort ${d.reasoningEffort}` : "";
      // Mode is part of the adopted identity, and the suppression above is exactly why it has to be
      // written here: `autoMode: true` means approvals are answered without prompting, which is a
      // safety-relevant fact a `/resume` audit must not have to infer.
      const plan = typeof d.planPhase === "string" && d.planPhase !== "off" ? `, plan ${d.planPhase}` : "";
      const auto = d.autoMode === true ? ", auto mode" : "";
      return `Session restored: ${d.messageCount ?? "?"} messages, ${d.tokenEstimate ?? "?"} tokens${model}${effort}${plan}${auto}${missing}`;
    },
  },
  // The departure record, written to the session being left. Paired with `session:restore`, which
  // announces the arrival — without both, a log answers "was this session resumed from?" only by
  // inference, and "was another session resumed from it?" not at all.
  "session:switch": {
    level: "info",
    category: "system",
    formatMessage: (event) => {
      const d = p(event);
      const from = d.fromSessionId ?? "unknown";
      const count = typeof d.messageCount === "number" ? ` (${d.messageCount} messages)` : "";
      const to = d.toSessionId ? ` → ${d.toSessionId}` : "";
      return `Session switched: leaving ${from}${count}${to}`;
    },
  },
  "session:save-error": {
    level: "error", // the only persisted record of a failed write; warn dropped at AGENT_LOG_LEVEL=error
    category: "system",
    // `target` names what failed; the old prefix made a failed LOG write read as a session save.
    formatMessage: (event) => `Failed to save ${p(event).target ?? "data"}: ${p(event).error ?? "unknown"}`,
  },
  "session:persist": {
    level: "debug",
    category: "system",
    formatMessage: (event) => {
      const d = p(event);
      const outcome = d.written === true ? "written" : d.skipped === true ? "skipped (unchanged)" : "not written";
      const ms = typeof d.durationMs === "number" ? `, ${d.durationMs}ms` : "";
      return `Session persist (${d.reason ?? "?"}): ${d.messages ?? 0} msgs, ${outcome}${ms}`;
    },
  },
  "context:inject": {
    level: "debug",
    category: "system",
    formatMessage: (event) => {
      const d = p(event);
      const kinds = Array.isArray(d.kinds) && d.kinds.length > 0 ? d.kinds.join(", ") : "?";
      const reason = d.reason ? ` (${d.reason})` : "";
      const bytes = typeof d.bytes === "number" ? `, ${d.bytes} bytes` : "";
      return `Context injected (${d.source ?? "?"})${reason}: ${kinds}${bytes}`;
    },
  },
  "session:diagnostic": SPECIALIZED_EVENT_LOG,
  "session:bootstrap-summary": {
    level: "info",
    category: "system",
    formatMessage: (event) => {
      const d = p(event);
      const disabled = typeof d.disabled === "number" && d.disabled > 0 ? `, ${d.disabled} disabled` : "";
      const failed = typeof d.failed === "number" && d.failed > 0 ? `, ${d.failed} failed` : "";
      const names =
        Array.isArray(d.disabledExtensions) && d.disabledExtensions.length > 0
          ? ` (${d.disabledExtensions
              .map((entry) => (entry && typeof entry.id === "string" ? entry.id : ""))
              .filter(Boolean)
              .join(", ")})`
          : "";
      return `Bootstrap complete: ${d.active ?? 0}/${d.attempted ?? 0} extensions active${disabled}${names}${failed}`;
    },
  },
  "session:deleted": {
    level: "info",
    category: "system",
    formatMessage: (event) => `Session deleted${p(event).sessionId ? `: ${p(event).sessionId}` : ""}`,
  },
  "session:title": SPECIALIZED_EVENT_LOG,
  "session:reset": {
    level: "info",
    category: "agent",
    formatMessage: (event) => {
      const d = p(event);
      return `Session reset (${d.reason ?? "unknown"})${d.previousStatus ? ` from ${d.previousStatus}` : ""}`;
    },
  },

  // ============================================================================
  // Turn lifecycle
  // ============================================================================
  "model:change": {
    level: "info",
    category: "agent",
    // Emitter-side exception: `ManagedAgent.emitEvent` drops this event entirely while a session
    // restore is adopting the persisted model (`sessionRestoreDepth > 0`), because the change was
    // made by neither the departure nor the target session — the target's `session:restore` row is
    // the record (it carries the adopted `model`). So there is deliberately NO `suppress` cell here:
    // a suppression would be too late, the fact never reaches the bus.
    formatMessage: (event) => {
      const d = p(event);
      const style = d.style ? ` (${d.style})` : "";
      const fallback = d.fallback === true ? " — requested model unavailable, kept the previous one" : "";
      return `Model: ${d.from ?? "?"} → ${d.to ?? "?"}${style}${fallback}`;
    },
  },
  // `session:mode` is a projection (suppressed by policy); this is its append-only counterpart.
  // Without the row, a run of approvals that never asked a human reads exactly like one that did.
  "mode:change": {
    level: "info",
    category: "agent",
    // Same emitter-side exception as `model:change`: a restore's effort adoption never reaches the
    // bus (the target never made that change; `session:restore` carries the adopted effort).
    formatMessage: (event) => {
      const d = p(event);
      if (d.field === "effort") {
        return `Reasoning effort: ${typeof d.reasoningEffort === "string" ? d.reasoningEffort : "default"}`;
      }
      return d.auto === true ? "Auto mode on" : "Auto mode off";
    },
  },
  "prompt:submit": {
    level: "info",
    category: "chat",
    // The message already carries a bounded, redacted preview. Without this hook the generic
    // summary ALSO wrote `promptPreview` (≤200 chars) into `data`, so every prompt reached disk
    // twice and the `data` copy was 2.5× the length the policy allows.
    data: (event) => {
      const prompt = p(event).prompt as string | undefined;
      return {
        promptBytes: prompt ? utf8ByteLength(prompt) : 0,
        // Conditional: `undefined` would be dropped by `JSON.stringify` at the sink, so an absent
        // field must be absent here too (the log's "undefined = unknown, no key" rule).
        ...(p(event).source !== undefined ? { source: p(event).source } : {}),
        ...(p(event).contextMessageCount !== undefined ? { contextMessageCount: p(event).contextMessageCount } : {}),
      };
    },
    formatMessage: (event) => {
      const prompt = p(event).prompt as string | undefined;
      const preview = prompt ? redactedPreview(prompt, 80) : "";
      const msgCount = p(event).contextMessageCount ?? "?";
      // A released steer/follow-up is a prompt too, but it did not start the turn — say so.
      const queued = p(event).source === "queued" ? " (queued)" : "";
      return `Prompt${queued}: ${preview}  (${msgCount} context messages)`;
    },
  },
  "prompt:before": {
    level: "debug",
    category: "chat",
    // This payload carries the FULL prompt but the row only reports the hook outcome; the generic
    // summary turned that into a 200-char user-prompt preview on every turn with extensions.
    data: (event) => {
      const prompt = p(event).prompt as string | undefined;
      return {
        promptBytes: prompt ? utf8ByteLength(prompt) : 0,
        hasTurnContext: p(event).hasTurnContext,
      };
    },
    formatMessage: (event) => {
      const hasTurn = p(event).hasTurnContext ? "turn+ctx" : "no-turn-ctx";
      return `Extension prompt hooks (${hasTurn})`;
    },
  },
  "side-query:mode": {
    level: "debug",
    category: "side-query",
    formatMessage: (event) => {
      const d = p(event);
      // A MODE DECISION, not a completed query: the request has not been issued yet, so a decision
      // followed by a failure must not read as "completed" then "failed".
      return `Side query (${d.purpose ?? "?"}) using ${d.mode ?? "?"} mode: ${d.reason ?? "decided"}`;
    },
  },
  "side-query:error": {
    // A structured attempt that is about to retry in text mode is a fallback, not the query's
    // outcome. It stays the same event (the structured attempt really failed) but must not read as
    // a final failure when the retry then succeeds.
    level: (event) => (p(event).fallback ? "info" : "warn"),
    category: "side-query",
    formatMessage: (event) => {
      const d = p(event);
      const retry = d.fallback ? `; retrying in ${d.fallback} mode` : "";
      return `Side query (${d.purpose ?? "?"}) failed in ${d.mode ?? "?"} mode${retry}: ${d.error ?? "unknown"}`;
    },
  },
  "turn:summary": {
    level: "info",
    category: "chat",
    formatMessage: (event) => {
      const d = p(event);
      // A parked turn is not a finished one: "Turn complete" on an approval wait is how the
      // majority-paused summaries ended up describing turns that had not ended.
      const headline =
        d.paused === true
          ? "Turn paused (waiting for input)"
          : `Turn complete${d.outcome ? ` (${d.outcome}${typeof d.cause === "string" ? `, ${d.cause}` : ""})` : ""}`;
      const phases = d.phases ?? "?";
      const toolCalls = d.toolCalls ?? "?";
      const inTokens = d.inputTokens ?? "?";
      const outTokens = d.outputTokens ?? "?";
      const cost = typeof d.costUsd === "number" && d.costUsd > 0 ? `, $${d.costUsd.toFixed(4)}` : "";
      const ms = d.durationMs ?? "?";
      return `${headline}: ${phases} phases, ${toolCalls} tools, ${inTokens}→${outTokens} tokens${cost}, ${ms}ms`;
    },
  },
  "agent:thinking": {
    level: "debug",
    category: "agent",
    formatMessage: (event) => {
      const d = p(event);
      // `[turn]`, not `[iter]`: this is the RUN-scoped turn index, not `agent:iteration` (per-chat).
      const turn = d.iteration != null ? ` [turn ${d.iteration}]` : "";
      const model = typeof d.model === "string" ? ` ${d.model}` : "";
      return `Model reasoning started${turn}${model}`;
    },
  },
  "agent:stop": {
    level: "info",
    category: "agent",
    formatMessage: (event) => {
      const d = p(event);
      const cause = typeof d.cause === "string" ? `, ${d.cause}` : "";
      return `Agent stop (${d.outcome ?? "unknown"}${cause})`;
    },
  },
  "agent:status": SPECIALIZED_EVENT_LOG,
  "extension:log": SPECIALIZED_EVENT_LOG,
  "hooks:echo": SPECIALIZED_EVENT_LOG,
  "agent:extension-error": {
    level: "error",
    category: "system",
    formatMessage: (event) => {
      const d = p(event);
      // The id is absent for a file that failed to import or a factory that threw before it had one;
      // printing a sentinel there ("disk"/"config") named an extension that does not exist.
      const phase = d.phase ? `${d.phase} ` : "";
      const id = typeof d.extensionId === "string" && d.extensionId ? ` "${d.extensionId}"` : "";
      return `Extension ${phase}failed${id}: ${d.error ?? "unknown"}`;
    },
  },
  "agent:extension-state": {
    level: (event) => (p(event).state === "error" ? "warn" : "info"),
    category: "system",
    // Startup load is in `session:bootstrap-summary`; runtime transitions only.
    suppress: (event) => p(event).bootstrap === true,
    formatMessage: (event) => {
      const d = p(event);
      const id = d.extensionId || "unknown";
      // `enabled` is `state === "active"`: a failed or empty activation must not read as "disabled".
      if (d.state === "error") {
        const detail = d.error ?? d.reason;
        return detail ? `Extension unavailable: "${id}" — ${detail}` : `Extension unavailable: "${id}"`;
      }
      if (d.enabled !== true) {
        if (d.state === "inactive" && d.reason) {
          return `Extension enabled but inactive: "${id}" — ${d.reason}`;
        }
        return d.reason ? `Extension disabled: "${id}" — ${d.reason}` : `Extension disabled: "${id}"`;
      }
      const state = d.state ? ` (${d.state})` : "";
      return d.reason ? `Extension enabled: "${id}"${state} — ${d.reason}` : `Extension enabled: "${id}"${state}`;
    },
  },
  "agent:event-handler-error": {
    level: "warn",
    category: "hooks",
    suppress: suppressRepeatedHandlerFailure,
    formatMessage: (event) => {
      const d = p(event);
      // A timeout stops the chain and fails an approval-gated call closed; a throw is contained.
      // (observer+timeout is defensive: observer dispatch is synchronous today.)
      const what =
        d.cause === "timeout"
          ? d.kind === "observer"
            ? "event observer timed out; frame dropped"
            : // Only `tool:before` turns the stop into a refusal; other points have no such consumer.
              typeof d.event === "string" && d.event.startsWith("tool:before")
              ? "interceptor timed out; chain stopped and the call was refused (fail-closed)"
              : "interceptor timed out; chain stopped"
          : d.kind === "observer"
            ? "event observer threw; frame dropped"
            : "interceptor threw; continuing without it";
      return `${what}: ${d.pattern ?? "*"} (${d.event ?? "?"})`;
    },
  },
  "agent:abort": {
    level: "warn",
    category: "agent",
    // The payload field is `cause` (renamed from `reason`, which now belongs to `agent:stop`
    // meaning the OUTCOME). Reading the old name rendered every abort as "unknown".
    formatMessage: (event) => `Agent aborted (${p(event).cause ?? "unknown"})`,
  },
  "agent:retry": {
    level: "warn",
    category: "llm",
    formatMessage: (event) => {
      const d = p(event);
      const head = `Retry ${d.attempt ?? "?"}/${d.maxAttempts ?? "?"} (${d.strategy ?? "unknown"})`;
      const wait = typeof d.delayMs === "number" ? ` in ${Math.round(d.delayMs / 1000)}s` : "";
      const err = d.error ? `: ${redactedPreview(String(d.error), 120)}` : "";
      return `${head}${wait}${err}`;
    },
  },
  "agent:stream-error": {
    level: "error",
    category: "agent",
    formatMessage: (event) => `Stream error: ${p(event).error ?? "unknown"}`,
  },

  // ============================================================================
  // LLM calls
  // ============================================================================
  "llm:request": {
    level: "debug",
    category: "llm",
    formatMessage: (event) => {
      const d = p(event);
      // `turnIndex` is the RUN-scoped turn (the same value `turn:start.turnIndex` carries), not the
      // per-`chat()` model-call counter that `llm:response.chatIterations` reports.
      const turn = d.turnIndex != null ? ` [turn ${d.turnIndex}]` : "";
      return `LLM request: ${d.model ?? "?"}${turn} (${d.messagesCount ?? "?"} msgs, ${d.toolsCount ?? 0} tools)`;
    },
  },
  "llm:response": {
    level: "info",
    category: "llm",
    formatMessage: (event) => {
      const d = p(event);
      const fr = d.finishReason ?? "?";
      const turn = d.turnIndex != null ? ` [turn ${d.turnIndex}]` : "";
      const inT = d.inputTokens ?? "?";
      const outT = d.outputTokens ?? "?";
      const cache = d.cacheReadTokens ? ` (cache +${d.cacheReadTokens})` : "";
      const reasoning = d.reasoningTokens ? ` (reasoning ${d.reasoningTokens})` : "";
      const cost = typeof d.costUsd === "number" && d.costUsd > 0 ? ` $${d.costUsd.toFixed(4)}` : "";
      const firstToken = typeof d.firstTokenMs === "number" ? `, first token ${d.firstTokenMs}ms` : "";
      const round = typeof d.roundElapsedMs === "number" ? `, round ${d.roundElapsedMs}ms` : "";
      const calls = typeof d.chatIterations === "number" ? ` (${d.chatIterations} model calls)` : "";
      const ms = d.durationMs ?? "?";
      // Tokens and cost belong to the LAST model call; `durationMs` covers the whole `chat()` (which
      // is one call for the main loop but N for a delegated run). One row carrying both scales read
      // as "$0.0123 (50 model calls)", i.e. as the total — so each side says which it is.
      return `LLM response: ${fr}${turn}  last call ${inT}→${outT} tokens${cache}${reasoning}${cost}${firstToken}${round}${calls}  chat ${ms}ms`;
    },
  },

  // ============================================================================
  // Tools
  // ============================================================================
  "agent:tool-start": {
    level: "debug",
    category: "tool",
    // An eager pre-fork start is labelled: the same call id is started again by the tool
    // phase whenever the eager run was discarded, and two identical lines is what let a
    // discarded subagent hide in plain sight.
    formatMessage: (event) =>
      p(event).source === "prefork"
        ? `Tool start: ${p(event).tool_name ?? "unknown"} (pre-fork)`
        : `Tool start: ${p(event).tool_name ?? "unknown"}`,
  },
  "agent:tool-approval-request": {
    level: "info",
    category: "approval",
    // Auto/plan execution answers this in the same tick: nobody is asked, and `agent:tool-start`
    // still records the call. Keeping the pair made 1,330 of one real session's 6,034 lines.
    //
    // The request suppresses on `auto` (what the pump knew when it asked) while the resolution
    // suppresses on `source` (what actually decided). A mode toggle between the two can therefore
    // leave one row without its twin; matching on `source` here is impossible without buffering the
    // request until the decision arrives, and `mode:change` is the row that explains the window.
    suppress: (event) => p(event).auto === true,
    formatMessage: (event) => `Approval requested: ${p(event).tool_name ?? "unknown"}`,
  },
  "agent:tool-approval-resolved": {
    level: "info",
    category: "approval",
    // Same fact as the request row above — suppressed by the decision's source, which the request
    // could not know. A human answer and a command-safety verdict keep their rows.
    //
    // The DECISION is part of the predicate: "auto" describes who answered, not what they said. Only
    // an auto-APPROVAL is machinery nobody was asked about; an auto-DENY (a policy refusal) is a tool
    // that did not run and must stay visible. Today `authorizeToolCall` only auto-approves, so this
    // is the guard that keeps that assumption from becoming an invisible rejection if it changes.
    suppress: (event) => p(event).source === "auto" && p(event).decision === "approved",
    formatMessage: (event) => {
      const d = p(event);
      const by = d.source === "policy" ? ", by policy" : d.source === "extension" ? ", by extension" : "";
      const reason = d.reason ? ` — ${d.reason}` : "";
      return `Approval resolved: ${d.tool_name ?? d.tool_call_id ?? "unknown"} (${d.decision ?? "?"}${by})${reason}`;
    },
  },
  "agent:tool-end": {
    level: "debug",
    category: "tool",
    // A tool that caught its own abort returns normally, so its `tool-end` carries the
    // cancel verdict. Worded as a cancel for the same reason `agent:tool-error` is:
    // otherwise a user-stopped call is indistinguishable from a clean success here.
    formatMessage: (event) => {
      const name = p(event).tool_name ?? "unknown";
      const duration = p(event).duration_ms;
      const suffix = duration != null ? ` (${duration}ms)` : "";
      // A refusal returns normally in TanStack, so `ok` cannot separate it from a success.
      if (p(event).denied === true) return `Tool denied: ${name}${suffix}`;
      return p(event).cancelled === true ? `Tool cancelled: ${name}${suffix}` : `Tool end: ${name}${suffix}`;
    },
  },
  "tool:phase": {
    level: "debug",
    category: "tool",
    // Scalar counts only: the held/approved/needsApproval/needsClient names are expanded in the
    // message; pending/executed stay counts (their full lists are recoverable from the surrounding
    // tool rows). Summarizing arrays here was the single largest per-row cost in a debug session
    // (this row is emitted on every pump).
    data: (event) => {
      const d = p(event);
      return {
        phase: d.phase,
        pendingCount: d.pendingCount,
        executedCount: d.executedCount,
        heldCount: d.heldCount,
        approvedCount: d.approvedCount,
        needsApprovalCount: d.needsApprovalCount,
        needsClientCount: d.needsClientCount,
      };
    },
    formatMessage: (event) => {
      const d = p(event);
      const phase = d.phase != null ? ` ${d.phase}` : "";
      const pending = typeof d.pendingCount === "number" ? d.pendingCount : 0;
      const executed = typeof d.executedCount === "number" ? d.executedCount : 0;
      const held = toolRefNames(d.held);
      const approved = toolRefNames(d.approved);
      const approval = toolRefNames(d.needsApproval);
      const client = toolRefNames(d.needsClient);
      const extra = [
        held ? `${d.heldCount ?? 0} held (${held})` : "",
        approved ? `${d.approvedCount ?? 0} approved pending (${approved})` : "",
        approval ? `${d.needsApprovalCount ?? 0} awaiting approval (${approval})` : "",
        client ? `${d.needsClientCount ?? 0} client (${client})` : "",
      ].filter(Boolean);
      return `Tool phase${phase}: ${pending} pending, ${executed} executed${extra.length ? `, ${extra.join(", ")}` : ""}`;
    },
  },
  "tool:settle": {
    level: "info",
    category: "tool",
    // Same rule as `tool:phase`: the message names the refs, the counts are the machine summary.
    data: (event) => {
      const d = p(event);
      return {
        cause: d.cause,
        includeInFlight: d.includeInFlight,
        count: d.count,
        truncatedCount: d.truncatedCount,
      };
    },
    formatMessage: (event) => {
      const d = p(event);
      const calls = toolRefNames(d.calls);
      const truncated = toolRefNames(d.truncatedCalls);
      const scope = d.includeInFlight === true ? "in-flight" : "incomplete";
      const parts = [calls ? `cancelled ${calls}` : "", truncated ? `interrupted ${truncated}` : ""].filter(Boolean);
      return `Tool settle (${d.cause ?? "engine"}, ${scope}): ${parts.join("; ") || "no calls"}`;
    },
  },
  "tool:resume": {
    level: "debug",
    category: "tool",
    formatMessage: (event) => {
      const d = p(event);
      return `Tool resume after approval: ${toolRefNames(d.calls) || "no calls"}`;
    },
  },
  "agent:client-tool-result": {
    level: "info",
    category: "tool",
    formatMessage: (event) => {
      const d = p(event);
      const output = d.output as { answer?: unknown; cancelled?: unknown } | undefined;
      const answer = typeof output?.answer === "string" ? output.answer : "";
      const suffix = answer ? ` — ${redactedPreview(answer, 120)}` : output?.cancelled === true ? " — cancelled" : "";
      return `Client tool result: ${d.tool_name ?? d.tool_call_id ?? "unknown"}${suffix}`;
    },
  },
  "agent:tool-error": {
    // A user abort arrives here as a failed tool call, so the message is worded as a cancel
    // when the payload says so — the level stays `warn` (the bridge also downgrades a
    // cancelled `error`), and a cancel is still worth seeing next to the real faults in the
    // log. What matters is that the line does not read as a tool fault.
    level: "warn",
    category: "tool",
    formatMessage: (event) =>
      p(event).cancelled === true
        ? `Tool cancelled: ${p(event).tool_name ?? "unknown"} — ${p(event).error ?? "unknown"}`
        : `Tool error: ${p(event).tool_name ?? "unknown"} — ${p(event).error ?? "unknown"}`,
  },

  // ============================================================================
  // Turn / message boundaries — observable, never default-logged (2-4 rows per turn would dominate
  // the timeline; a consumer that wants them persists them under its own scope).
  // ============================================================================
  "tool:projection-error": {
    level: "warn",
    category: "tool",
    formatMessage: (event) =>
      `Tool output projection failed (${p(event).tool_name ?? "unknown"}): ${p(event).error ?? "unknown"}`,
  },
  "turn:start": false,
  "turn:end": false,
  "message:start": false,
  "message:end": false,

  // ============================================================================
  // Memory
  // ============================================================================
  "memory:prefetch": SPECIALIZED_EVENT_LOG,
  "memory:extract": SPECIALIZED_EVENT_LOG,
  "memory:consolidate": SPECIALIZED_EVENT_LOG,

  // ============================================================================
  // Compaction
  // ============================================================================
  "compaction:auto-start": SPECIALIZED_EVENT_LOG,
  "compaction:auto-complete": SPECIALIZED_EVENT_LOG,
  "compaction:auto-error": SPECIALIZED_EVENT_LOG,
  "compaction:manual-start": SPECIALIZED_EVENT_LOG,
  "compaction:manual-complete": SPECIALIZED_EVENT_LOG,
  "compaction:manual-error": SPECIALIZED_EVENT_LOG,
  "compaction:reactive-start": {
    level: "info",
    category: "compaction",
    formatMessage: (event) =>
      `Reactive compact triggered (retry ${p(event).retry ?? "?"}/${p(event).maxRetries ?? "?"})`,
  },
  "compaction:reactive-complete": {
    level: "info",
    category: "compaction",
    formatMessage: (event) =>
      `Reactive compact: ${p(event).originalCount ?? "?"}→${p(event).compactedCount ?? "?"} messages, ` +
      `${p(event).tokensBefore ?? "?"}→${p(event).tokensAfter ?? "?"} tokens`,
  },
  "compaction:reactive-error": {
    level: "error",
    category: "compaction",
    formatMessage: (event) => `Reactive compact failed: ${p(event).error ?? "unknown"}`,
  },
  "compaction:reactive-max-retries": {
    level: "error",
    category: "compaction",
    formatMessage: () => "Reactive compact: max retries exceeded, giving up",
  },
  "compaction:cache-cleanup-error": {
    level: "warn",
    category: "compaction",
    // The three compaction paths share this event, so the LINE has to name the path: `stage` used
    // to live only in `data`, and the auto path never set it at all. Missing means auto (the only
    // producer that emits without one).
    formatMessage: (event) => {
      const stage = p(event).stage;
      const where = typeof stage === "string" ? stage : "auto";
      return `Post-compact cache cleanup failed (${where}): ${p(event).error ?? "unknown"}`;
    },
  },
  "job:changed": SPECIALIZED_EVENT_LOG,
  "run:wake": {
    level: "debug",
    category: "agent",
    formatMessage: (event) => `Wake turn (${p(event).cause ?? "unknown"})`,
  },

  // ============================================================================
  // Subagents
  // ============================================================================
  "subagent:created": {
    level: "info",
    category: "system",
    formatMessage: (event) => `Subagent created: ${p(event).subagentId ?? event.agentId}${taskBindingSuffix(p(event))}`,
  },
  "subagent:started": {
    level: "info",
    category: "system",
    formatMessage: (event) =>
      `Subagent started: ${p(event).description ?? event.agentId}${taskBindingSuffix(p(event))}`,
  },
  /**
   * Not logged BY DEFAULT: the queue is UI state, re-published on every admission and discard, so a
   * line per emission would flood the timeline with a fact the task rows already show. `false` is the
   * "no log line unless a policy opts in" marker this table uses for telemetry cells; projection
   * cells (see `PROJECTION_EVENT_LOG_RULES`) are never writable, overrides included.
   */
  "subagent:queue": false,
  /** An eagerly started `task` run was thrown away — the line that names an orphan. */
  "subagent:prefork-discarded": {
    level: "warn",
    category: "system",
    formatMessage: (event) => {
      const ids = p(event).subagentIds;
      const spawned =
        Array.isArray(ids) && ids.length > 0 ? ` — aborted ${ids.join(", ")}` : " — no subagent spawned yet";
      return `Pre-fork discarded (${p(event).cause ?? "unknown"}): tool call ${p(event).toolCallId ?? "?"}${spawned}`;
    },
  },
  "subagent:completed": {
    level: "info",
    category: "system",
    // The summary is model-written and `task` runs with `SUBAGENT_NO_TRUNCATE`, so an inline copy is
    // an unbounded JSONL line. Truncated here, same as the payload previews.
    formatMessage: (event) => {
      const summary =
        typeof p(event).summary === "string" ? redactedPreview(p(event).summary as string, 200) : "(no summary)";
      // The child's own cost, because the parent's `llm:response` rows cover only the parent's calls
      // (a worker runs its whole loop in ONE `chat()`), so this is the only row where a delegated
      // run's billing is visible.
      const cost = typeof p(event).costUsd === "number" ? ` $${(p(event).costUsd as number).toFixed(4)}` : "";
      return `Subagent completed: ${summary}${cost}${taskBindingSuffix(p(event))}`;
    },
  },
  "subagent:error": {
    level: "error",
    category: "system",
    // A cancelled subagent reuses this event, but the payload is then the partial
    // narration rather than a fault — worded as a cancel so the log does not read as
    // a failure with a whole paragraph of prose as its error. The level stays `error`; the
    // bridge downgrades a cancelled payload to `warn`, matching how `agent:tool-error`
    // handles the same two-way payload.
    formatMessage: (event) => {
      const d = p(event);
      if (d.cancelled === true) {
        const stopReason = d.stopReason as SubagentStopReason | undefined;
        let wording = SUBAGENT_STOP_WORDING.unknown;
        if (stopReason && Object.hasOwn(SUBAGENT_STOP_WORDING, stopReason)) {
          wording = SUBAGENT_STOP_WORDING[stopReason];
        }
        return `${wording}: ${d.subagentId ?? event.agentId}${taskBindingSuffix(d)}`;
      }
      return `Subagent error: ${d.error ?? "unknown"}${taskBindingSuffix(d)}`;
    },
  },
  "subagent:progress-summary-error": {
    level: "warn",
    category: "system",
    formatMessage: (event) =>
      `Progress summary failed for subagent ${p(event).subagentId ?? event.agentId}:${taskBindingSuffix(p(event))} ${
        p(event).error ?? "unknown"
      }`,
  },
  "subagent:destroyed": {
    level: "info",
    category: "system",
    formatMessage: (event) =>
      `Subagent destroyed: ${p(event).subagentId ?? event.agentId}${taskBindingSuffix(p(event))}`,
  },
  "subagent:phase": {
    level: "debug",
    category: "agent",
    formatMessage: (event) => `Subagent phase → ${p(event).phase ?? "?"}`,
  },

  // ============================================================================
  // Plan mode
  // ============================================================================
  "plan:enter": {
    level: "info",
    category: "agent",
    formatMessage: () => "Plan mode: planning (read-only)",
  },
  "plan:ready": {
    level: "info",
    category: "agent",
    formatMessage: (event) => `Plan ready (${p(event).stepCount ?? "?"} steps) — /mode execute to run`,
  },
  "plan:execute": {
    level: "info",
    category: "agent",
    formatMessage: (event) => {
      const steps = p(event).stepCount ?? "?";
      const replaced = p(event).replacedExistingTodos ? " (replaced existing todos)" : "";
      return `Plan execution started (${steps} steps)${replaced}`;
    },
  },
  "plan:cancel-execution": {
    level: "info",
    category: "agent",
    formatMessage: () => "Plan execution paused — back to ready (read-only)",
  },
  "plan:todo-replaced": {
    level: "info",
    category: "agent",
    formatMessage: (event) => `Plan todos replaced previous list (${p(event).stepCount ?? "?"} steps)`,
  },
  "plan:retro": {
    level: "info",
    category: "agent",
    formatMessage: () => "Plan retrospective — review against the plan, then complete_plan or /mode done",
  },
  "plan:complete": {
    level: "info",
    category: "agent",
    formatMessage: () => "Plan complete — plan mode off",
  },
  "plan:exit": {
    level: "info",
    category: "agent",
    formatMessage: () => "Plan mode off",
  },
};

/**
 * Session-projection events: snapshots of state a host reads from a session channel.
 *
 * They are the second half of the registry (`AgentEvents` minus the telemetry map), and they must be
 * decisions rather than omissions: a snapshot re-publishes on every change, so recording one is the
 * fastest way to make the timeline unreadable. Typed as an exhaustive `false` map so a new projection
 * event cannot land without the author stating it.
 */
export const PROJECTION_EVENT_LOG_RULES: Record<Exclude<AgentEventType, TelemetryEventType>, false> = {
  "agent:state": false,
  "session:messages": false,
  "session:queues": false,
  "session:usage": false,
  "session:todos": false,
  "session:plan": false,
  "session:summary": false,
  "session:mode": false,
  "session:extensions": false,
  "session:tool-presentation": false,
  "session:interaction": false,
  "agent:iteration": false,
  "session:jobs": false,
  "session:subagents": false,
  "extension:ui": false,
  "tool:chunk": false,
  "tool:clear": false,
};

/** Default event → log rule lookup (projection events are explicit suppressions). */
export const DEFAULT_EVENT_LOG_RULES: Partial<Record<AgentEventType, EventLogRuleEntry>> = {
  ...TELEMETRY_EVENT_LOG_RULES,
  ...PROJECTION_EVENT_LOG_RULES,
};
