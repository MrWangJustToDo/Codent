/**
 * Events whose log row is written by a dedicated handler instead of the generic rule table.
 *
 * These are the events where "one message per entry" is not enough: MCP logs one row per server
 * plus a config-source row, the memory events are silent except on failure, and the compaction
 * events have three different shapes. They used to sit in the rule table as `false`, which read as
 * "suppressed" and was in fact never consulted (the bridge's `switch` returned first) — seven dead
 * rows. The table now marks them `"specialized"` and this module is the one place the handlers live,
 * so the marker and the implementation cannot drift.
 */

import { LOG_LEVEL_SET } from "../agent-log/types.js";
import { backgroundWorkKind, backgroundWorkNoun } from "../jobs/background-work.js";

import { eventError } from "./event-error.js";
import { hookEchoesEnabled } from "./hooks-echo.js";
import { readEventPayload as p, redactedPreview, summarizePayload } from "./payload.js";
import { logCategorySchema } from "./schemas.js";

import type { SessionDiagnosticArea } from "../../runtime-types/agent-event-payloads.js";
import type { McpConfigSourceKind } from "../../runtime-types/mcp-status.js";
import type { AgentEvent } from "../agent-event-bus";
import type { AgentLog } from "../agent-log/agent-log.js";
import type { LogCategory, LogLevel } from "../agent-log/types.js";
import type { McpServerStatus } from "../mcp/manager.js";

/** A handler that writes its own rows for one event type. */
export type SpecializedEventLogHandler = (log: AgentLog, event: AgentEvent) => void;

/**
 * Write one row stamped with the originating event type.
 *
 * The generic rule path stamps `event` ("each entry stamped with the originating event type"),
 * but the specialized handlers used the bare `log.info` API and lost it — so the MCP / memory /
 * compaction rows could not be filtered by event at all. One helper, so a new handler cannot
 * forget it.
 */
function entry(
  log: AgentLog,
  event: AgentEvent,
  level: "debug" | "info" | "warn" | "error",
  category: LogCategory,
  message: string,
  data?: Record<string, unknown>,
  error?: Error
): void {
  log.eventEntry(level, category, event.type, message, data, error, event.runId, event.sessionId);
}

/** Runtime list of the log categories, for narrowing a payload value. Derived from the schema so a
 * new category cannot be accepted by the sink but silently downgraded to `hooks` here. */
const LOG_CATEGORIES: readonly LogCategory[] = logCategorySchema.options as readonly LogCategory[];

/** `session:mcp` rows already written per log, keyed by `(level,message)`.
 *
 * The event is RETAINED — a snapshot re-published whenever an extension's state changes — but its
 * rule cell is a specialized handler, not `false`. Logging it verbatim therefore wrote the SAME fact
 * once per extension transition (one measured session had 33 identical "No MCP servers configured"
 * rows, seven of them inside 40ms). A snapshot is news only when a row changed.
 *
 * Dedupe is per ROW, not per snapshot signature: resetting the whole set on any change rewrote a
 * line for every unchanged server when one server connected. The memo is level-aware in BOTH
 * directions: a row hidden by `AGENT_LOG_LEVEL` is not recorded, so it is written once it becomes
 * visible, and a visible one is never emitted twice.
 *
 * The key is scoped to the SESSION (switching conversations must re-announce the server set into the
 * new slice of the file). Two limits are deliberate: a row published while `sessionId` is still
 * unknown (build-time, no session data yet) keys on `""` and is written a second time once the id
 * appears, and a switch where BOTH sides lack an id cannot be told apart — there is nothing else to
 * key on, and inventing one would re-announce the same set on every unrelated extension change. */
const lastMcpRows = new WeakMap<AgentLog, Set<string>>();

/** One row's identity — scoped to the session, so a switch re-announces the server set. */
function mcpRowKey(row: { level: LogLevel; message: string }, sessionId: string | undefined): string {
  return `${sessionId ?? ""}\u0000${row.level}\u0000${row.message}`;
}

function logSessionMcp(log: AgentLog, event: AgentEvent): void {
  const configSourceKind = p(event).configSourceKind as McpConfigSourceKind | undefined;
  const configLoadedFrom = p(event).configLoadedFrom as string | undefined;
  const servers = (p(event).servers as McpServerStatus[] | undefined) ?? [];

  const rows: Array<{ level: LogLevel; message: string; error?: string }> = [];
  // The source is the answer to "why did my mcp.json not apply?", so a session-options session
  // says so explicitly — without it the absence of a config path reads as "no config found".
  if (configSourceKind === "session-options") {
    rows.push({
      level: "info",
      message: "MCP config: supplied by the session's create options (config file not consulted)",
    });
  } else if (configLoadedFrom) {
    rows.push({ level: "info", message: `MCP config: ${configLoadedFrom}` });
  }
  if (servers.length === 0) {
    rows.push({ level: "debug", message: "No MCP servers configured" });
  } else {
    for (const server of servers) {
      if (server.status === "connected") {
        // `name/transport` is the shape the MCP diagnostics have always used, and it is what makes
        // "which server, over which transport" answerable from one line. It lives HERE (event →
        // single policy) rather than as a second `ctx.logger` row in the extension.
        rows.push({
          level: "info",
          message: `MCP server: ${server.name}/${server.transport} (${server.toolCount ?? 0} tools)`,
        });
      } else if (server.status === "disabled") {
        // A deliberate `enabled: false` is not a failure. Logging it as one put a false "MCP server
        // failed" line in every session's agent.log for a server the user switched off on purpose.
        rows.push({ level: "debug", message: `MCP server disabled: ${server.name}` });
      } else {
        rows.push({
          level: "warn",
          message: `MCP server failed: ${server.name} — ${server.error ?? "unknown"}`,
          // A failed server is a fault row: carry the structured error so readers filtering on
          // `entry.error` (quality reports, log queries) see it, not only the message text.
          error: server.error ?? "unknown",
        });
      }
    }
  }

  const previous = lastMcpRows.get(log);
  // Per-row dedupe. A signature change used to reset the whole `written` set, so adding or dropping
  // one server rewrote a line for every UNCHANGED server; rows are what "news" means here. Keys
  // whose row is gone from the current snapshot are pruned, so a server that leaves and comes back
  // logs again.
  const currentKeys = new Set(rows.map((row) => mcpRowKey(row, event.sessionId)));
  const written = new Set([...(previous ?? [])].filter((key) => currentKeys.has(key)));
  for (const row of rows) {
    const key = mcpRowKey(row, event.sessionId);
    if (log.isLevelEnabled?.(row.level) === false || written.has(key)) continue;
    entry(log, event, row.level, "system", row.message, undefined, row.error ? eventError(row.error) : undefined);
    written.add(key);
  }
  lastMcpRows.set(log, written);
}

function logMemoryPrefetch(log: AgentLog, event: AgentEvent): void {
  if (log.isLevelEnabled?.("warn") === false) return;
  const status = p(event).status as string | undefined;
  if (status === "error") {
    const text = typeof p(event).error === "string" ? (p(event).error as string) : "unknown";
    entry(log, event, "warn", "memory", `Memory prefetch failed: ${text}`, undefined, eventError(text));
  }
  // start/selected/empty/skip outcomes are silent — not actionable per-entry.
}

function logMemoryExtract(log: AgentLog, event: AgentEvent): void {
  if (log.isLevelEnabled?.("warn") === false) return;
  const status = p(event).status as string | undefined;
  if (status === "error") {
    const text = typeof p(event).error === "string" ? (p(event).error as string) : "unknown";
    entry(log, event, "warn", "memory", `Memory extraction failed: ${text}`, undefined, eventError(text));
  }
  // start/complete/empty/queued/skip-short/skip-no-adapter are silent — not
  // actionable per-entry. LLM failures are not reported here either: the
  // side-query port logs them once, under its own category.
}

function logMemoryConsolidate(log: AgentLog, event: AgentEvent): void {
  if (log.isLevelEnabled?.("warn") === false) return;
  const status = p(event).status as string | undefined;
  if (status === "error") {
    const text = typeof p(event).error === "string" ? (p(event).error as string) : "unknown";
    entry(log, event, "warn", "memory", `Memory consolidation failed: ${text}`, undefined, eventError(text));
  }
  // complete/start/skip are silent — not actionable per-entry.
}

function logJobChanged(log: AgentLog, event: AgentEvent): void {
  const d = p(event);
  const status = typeof d.status === "string" ? d.status : "unknown";
  const previous = typeof d.previousStatus === "string" ? d.previousStatus : undefined;
  const terminal = status !== "running";
  // A start is a debug fact (the `run_command` / `task` row already shows it); a terminal transition
  // is the row the timeline needs, and a restored job's first observation is not a transition at all.
  // A FAILED terminal state is the one worth `warn`: at the default `info` threshold a background
  // command that exited non-zero had no row at all once the level was raised to quieten the log.
  const level = status === "failed" ? "warn" : terminal ? "info" : "debug";
  if (log.isLevelEnabled?.(level) === false) return;
  const exit = typeof d.exitCode === "number" ? ` (exit ${d.exitCode})` : "";
  const label = typeof d.label === "string" ? ` — ${redactedPreview(d.label, 80)}` : "";
  // Both background kinds report through this one event, so the noun has to travel with it — a task
  // row logged as "Job job_x" would send anyone reading the timeline to the wrong surface.
  const kind = backgroundWorkKind(d.kind);
  const noun = backgroundWorkNoun(kind);
  const what = terminal ? `${noun} ${d.jobId ?? "?"} ${status}` : `${noun} ${d.jobId ?? "?"} started`;
  const from = previous && previous !== status ? ` (from ${previous})` : "";
  // A failed background unit is a fault row: carry `entry.error` like every other fault, so a
  // `level >= warn && error` filter (or a reader grepping for stack/error blocks) finds it. The
  // fault is the exit code, not an exception, so the text names it instead of inventing a stack.
  const failure =
    status === "failed"
      ? eventError(`${noun} ${typeof d.jobId === "string" ? d.jobId : "?"} failed${exit}`)
      : undefined;
  entry(
    log,
    event,
    level,
    "tool",
    `${what}${exit}${from}${label}`,
    {
      jobId: d.jobId,
      status,
      kind,
      ...(previous ? { previousStatus: previous } : {}),
      ...(d.exitCode !== undefined ? { exitCode: d.exitCode } : {}),
    },
    failure
  );
}

function logCompactionAutoStart(log: AgentLog, event: AgentEvent): void {
  if (log.isLevelEnabled?.("info") === false) return;
  entry(log, event, "info", "compaction", "Auto-compacting context...");
}

function logCompactionAutoComplete(log: AgentLog, event: AgentEvent): void {
  if (log.isLevelEnabled?.("info") === false) return;
  entry(
    log,
    event,
    "info",
    "compaction",
    `Auto-compact: ${p(event).tokensBefore ?? "?"}→${p(event).tokensAfter ?? "?"} tokens`
  );
}

function logCompactionAutoError(log: AgentLog, event: AgentEvent): void {
  if (log.isLevelEnabled?.("error") === false) return;
  const error = (p(event).error as string | undefined) ?? "unknown";
  // The payload carries the message, not the exception: `eventError` keeps the text without
  // inventing a stack at the logger (which would point every reader at this file). Cache-cleanup
  // failures do not come through here — that callback is async and runs after the lease finished,
  // so it has its own event (`compaction:cache-cleanup-error`).
  entry(log, event, "error", "compaction", `Auto-compact failed: ${error}`, undefined, eventError(error));
}

// A manual `/compact` is the user's own action, so its lines say so — borrowing the "Auto-" prefix
// made the timeline unable to answer "did the loop compact, or did I?".
function logCompactionManualStart(log: AgentLog, event: AgentEvent): void {
  if (log.isLevelEnabled?.("info") === false) return;
  entry(log, event, "info", "compaction", "Compacting context (manual)...");
}

function logCompactionManualComplete(log: AgentLog, event: AgentEvent): void {
  if (log.isLevelEnabled?.("info") === false) return;
  entry(
    log,
    event,
    "info",
    "compaction",
    `Manual compact: ${p(event).tokensBefore ?? "?"}→${p(event).tokensAfter ?? "?"} tokens`
  );
}

function logCompactionManualError(log: AgentLog, event: AgentEvent): void {
  if (log.isLevelEnabled?.("error") === false) return;
  const error = (p(event).error as string | undefined) ?? "unknown";
  entry(log, event, "error", "compaction", `Manual compact failed: ${error}`, undefined, eventError(error));
}

/** Transition events whose meaning is already carried by a dedicated event. */
const MECHANICAL_STATE_EVENTS: ReadonlySet<string> = new Set([
  "prepare",
  "stream-chunk",
  "settle",
  "reset",
  "compaction-start",
  "compaction-end",
  "teardown",
]);

/** Terminal outcomes a reader scans for, whatever moved the status there. */
const NOTABLE_STATUSES: ReadonlySet<string> = new Set(["error", "aborted"]);

function logAgentStatus(log: AgentLog, event: AgentEvent): void {
  const d = p(event);
  const to = typeof d.to === "string" ? d.to : "unknown";
  // NOTABLE_STATUSES decides both retention AND loudness: "running → error" at `info` vanished at
  // `AGENT_LOG_LEVEL=warn`, which is exactly the level a reader raises when they are looking for
  // failures. A fault terminal is a fault row; everything else stays `info`.
  const level = to === "error" ? "error" : to === "aborted" ? "warn" : "info";
  if (log.isLevelEnabled?.(level) === false) return;
  const from = typeof d.from === "string" ? d.from : "?";
  const stateEvent = typeof d.event === "string" ? d.event : undefined;
  const wait = typeof d.wait === "string" ? d.wait : undefined;
  if (!NOTABLE_STATUSES.has(to)) {
    // A transition nobody explained is worth a row; the pump's bookkeeping is not.
    if (stateEvent) {
      if (MECHANICAL_STATE_EVENTS.has(stateEvent)) {
        // A client question has no request/resolve row (`ask_user` emits neither), so the
        // `settle` that leaves `awaiting_user` is the only record that the answer landed.
        if (!(stateEvent === "settle" && from === "awaiting_user")) return;
      }
      // An approval pause is bracketed by the request/resolve rows; a client question is not,
      // so its pause stays visible. The matching RESUME carries no `wait` (the event clears it),
      // so it must be recognized by the state it leaves: only `awaiting_user` has a visible pause
      // to close.
      if (stateEvent === "pause" && wait !== "question") return;
      if (stateEvent === "resume" && from !== "awaiting_user") return;
    }
    // No `event`: a legacy `setStatus` transition is still worth a row.
  }
  entry(
    log,
    event,
    level,
    "agent",
    `Status: ${from} → ${to}`,
    {
      from: d.from,
      to,
      ...(stateEvent ? { event: stateEvent } : {}),
      ...(wait ? { wait } : {}),
    },
    to === "error" ? eventError(typeof d.error === "string" && d.error.length > 0 ? d.error : "unknown") : undefined
  );
}

/**
 * Which log category a subsystem's note belongs to.
 *
 * Area → category, not event → category: the diag event is one wire shape for a dozen subsystems,
 * and the on-disk vocabulary (`memory`, `skill`, `hooks`, …) has to keep grouping them as it did
 * when each site picked its own category. The mapping is exhaustive over `SessionDiagnosticArea`
 * on purpose — a new area must decide its bucket instead of silently landing in `system`.
 */
const DIAGNOSTIC_CATEGORY: Record<SessionDiagnosticArea, LogCategory> = {
  doc: "agent",
  skill: "skill",
  memory: "memory",
  extension: "system",
  compaction: "compaction",
  middleware: "agent",
  capability: "agent",
  tool: "tool",
  stream: "agent",
  context: "agent",
  jobs: "system",
  session: "system",
  model: "agent",
};

function logSessionDiagnostic(log: AgentLog, event: AgentEvent): void {
  const d = p(event);
  const level = typeof d.level === "string" && LOG_LEVEL_SET.has(d.level) ? (d.level as LogLevel) : "warn";
  if (log.isLevelEnabled?.(level) === false) return;
  const area = typeof d.area === "string" ? (d.area as SessionDiagnosticArea) : "session";
  const category = DIAGNOSTIC_CATEGORY[area] ?? "system";
  const message = `[${area}] ${typeof d.message === "string" ? d.message : "diag"}`;
  // `details` is a shallow scalar map by type, and it still goes through the same summarizer as
  // every other payload: the previous handler wrote it verbatim, so a nested value bypassed the
  // size cap (the auto-compact `segmentTokens` array was the first to grow).
  const details =
    d.details !== undefined && typeof d.details === "object" && d.details !== null
      ? summarizePayload(d.details as Record<string, unknown>)
      : undefined;
  const errorText =
    typeof d.error === "string" ? eventError(d.error) : level === "error" ? eventError(message) : undefined;
  entry(log, event, level, category, message, details, errorText);
}

function logSessionTitle(log: AgentLog, event: AgentEvent): void {
  const d = p(event);
  const level = d.ok === true ? "info" : "warn";
  if (log.isLevelEnabled?.(level) === false) return;
  if (d.ok === true) {
    entry(log, event, "info", "system", `Session title: ${typeof d.name === "string" ? d.name : "(unnamed)"}`);
    return;
  }
  const text = typeof d.error === "string" ? d.error : "unknown";
  // The structured `entry.error` is part of the contract for every fault row (`event-log-bridge.ts`
  // states it explicitly): a reader filters failures by that field, and a specialized handler that
  // only wrote the message made title failures invisible to exactly that filter.
  entry(log, event, "warn", "system", `Session title failed: ${text}`, undefined, eventError(text));
}

function logExtensionLog(log: AgentLog, event: AgentEvent): void {
  const d = p(event);
  const level = d.level === "debug" || d.level === "warn" || d.level === "error" ? d.level : "info";
  if (log.isLevelEnabled?.(level) === false) return;
  const message = typeof d.message === "string" ? d.message : "";
  // A lifecycle-hook row has no extension to attribute: the hook name used to be written into
  // `extensionId`, which produced `[extension:session:bootstrap]` and broke per-extension stats.
  const isLifecycle = d.source === "lifecycle";
  // `ctx.logger.log(level, category, msg)` may name a category; an unknown one falls back to the
  // row's own kind. Core lifecycle-hook rows belong to `hooks`; an extension's own output is
  // `extension` — one bucket used to swallow both, which made a category filter misleading.
  const category =
    typeof d.category === "string" && (LOG_CATEGORIES as readonly string[]).includes(d.category)
      ? (d.category as LogCategory)
      : isLifecycle
        ? "hooks"
        : "extension";
  const label = isLifecycle
    ? `lifecycle:${typeof d.hook === "string" ? d.hook : "hook"}`
    : `extension:${typeof d.extensionId === "string" ? d.extensionId : "unknown"}`;
  const fullMessage = `[${label}] ${message}`;
  // Every fault row carries structured `entry.error`, not only rows synthesized by the bridge:
  // an extension/diagnostic row at `level: "error"` with no payload `error` still needs it for
  // readers that filter failures by that field.
  const errorText = level === "error" ? eventError(message || label) : undefined;
  entry(log, event, level, category, fullMessage, undefined, errorText);
}

/**
 * Opt-in hook echoes (`MY_AGENT_LOG_HOOKS`).
 *
 * The flag is read in policy (`hooks-echo.ts`), and the emitter asks the same predicate before it
 * builds a payload: the event is observable, so emitting one per hook call leaks them to every
 * `observeAny` subscriber even when nothing is recorded.
 */
function logHookEcho(log: AgentLog, event: AgentEvent): void {
  if (!hookEchoesEnabled()) return;
  if (log.isLevelEnabled?.("debug") === false) return;
  const d = p(event);
  const middleware = typeof d.middleware === "string" ? d.middleware : "anonymous";
  const hook = typeof d.hook === "string" ? d.hook : "?";
  entry(log, event, "debug", "hooks", `middleware:${middleware}:${hook}`, {
    ...(d.phase !== undefined ? { phase: d.phase } : {}),
    ...(d.iteration !== undefined ? { iteration: d.iteration } : {}),
  });
}

const HANDLERS = {
  "session:mcp": logSessionMcp,
  "session:diagnostic": logSessionDiagnostic,
  "session:title": logSessionTitle,
  "agent:status": logAgentStatus,
  "job:changed": logJobChanged,
  "extension:log": logExtensionLog,
  "hooks:echo": logHookEcho,
  "memory:prefetch": logMemoryPrefetch,
  "memory:extract": logMemoryExtract,
  "memory:consolidate": logMemoryConsolidate,
  "compaction:auto-start": logCompactionAutoStart,
  "compaction:auto-complete": logCompactionAutoComplete,
  "compaction:auto-error": logCompactionAutoError,
  "compaction:manual-start": logCompactionManualStart,
  "compaction:manual-complete": logCompactionManualComplete,
  "compaction:manual-error": logCompactionManualError,
} satisfies Record<string, SpecializedEventLogHandler>;

/** The event types that own a dedicated handler. One source with {@link SPECIALIZED_EVENT_LOG_HANDLERS}. */
export type SpecializedEventLogType = keyof typeof HANDLERS;

/** Dedicated handlers, keyed by event type (the bridge dispatches through this map). */
export const SPECIALIZED_EVENT_LOG_HANDLERS: Readonly<Record<SpecializedEventLogType, SpecializedEventLogHandler>> =
  HANDLERS;

/** Every event type with a dedicated handler, as a runtime value. */
export const SPECIALIZED_EVENT_LOG_TYPES = Object.keys(HANDLERS) as SpecializedEventLogType[];
