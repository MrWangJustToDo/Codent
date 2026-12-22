/**
 * Unified agent event system — authoritative type map.
 *
 * `AgentEvents` is the single source of truth for observer event names and
 * payload types. It merges the former lifecycle/telemetry vocabulary
 * ({@link AgentEventPayloadMap}) with the session channel projection events.
 *
 * **Core-owned.** Do NOT add events with `declare module` augmentation: three tables are exhaustive
 * over this union (`AGENT_EVENT_META`, `EXTENSION_EVENT_VISIBILITY`, `DEFAULT_EVENT_LOG_RULES`), so
 * an augmented key type-checks in the consumer while every one of those tables lacks it at runtime —
 * the event would be silently unobservable, unprojected and unlogged. A third-party event needs a
 * runtime registration path with defaults, which does not exist yet; extensions extend tools,
 * commands, hooks and context sections instead.
 *
 * Two dispatch modes share this registry:
 * - observer `emit` — synchronous, fire-and-forget, error-isolated;
 * - interceptor `intercept` — async, ordered, shared mutable event, cancel
 *   short-circuits (see {@link InterceptableEvent}/{@link EventInterceptor}).
 */

import type {
  AgentSessionChannel,
  AgentSessionChannelPayloads,
  AgentSessionSubagentSummary,
} from "../../agent-session/types.js";
import type { AgentEventPayloadMap } from "../../runtime-types/agent-event-payloads.js";
import type {
  AgentIterationState,
  AgentL1State,
  AgentMode,
  QueuedMessagesSnapshot,
  QueuedSubagentTask,
  SessionInteractionsSnapshot,
  SessionJobsSnapshot,
  UsageChangeSnapshot,
} from "../../runtime-types/session-payloads.js";
import type { DispatchRank } from "../dispatch-order.js";
import type {
  EventInterceptor,
  ExtensionInfo,
  ExtensionRenderPayload,
  ExtensionUiContext,
  InterceptableEvent,
} from "../extension/types.js";
import type { PlanModeState } from "../plan/plan-mode-controller.js";
import type { AgentStreamEvent, StreamingChunk } from "../stream-hub/types.js";
import type { TodoItem } from "../todo/types.js";
import type { ToolPresentationInfo } from "../tools/presentation/types.js";
import type { UIMessage } from "@tanstack/ai";

// ============================================================================
// Event map
// ============================================================================

/** Transport-agnostic extension-UI notification (session `extension-ui` channel). */
export type AgentExtensionUiEvent =
  | { type: "render"; surface: string; key: string; payload: ExtensionRenderPayload | null }
  | { type: "notify"; message: string; level?: "success" | "info" | "error" }
  | { type: "context"; context: ExtensionUiContext };

/**
 * Authoritative observer event map. Keys that are not part of
 * {@link AgentEventPayloadMap} are the session/channel projection events.
 */
export interface AgentEvents extends AgentEventPayloadMap {
  /** L1 agent state: status / name / error / pendingApproval / retry. */
  "agent:state": AgentL1State;
  /** Full UI message array. */
  "session:messages": UIMessage[];
  /** Steer / follow-up queue snapshot. */
  "session:queues": QueuedMessagesSnapshot;
  /** Token + cost usage snapshot. */
  "session:usage": UsageChangeSnapshot;
  /** Todo list + title. */
  "session:todos": { items: TodoItem[]; title: string | null };
  /** Plan mode state. */
  "session:plan": PlanModeState;
  /** Summary stream event (task/compact). */
  "session:summary": AgentStreamEvent;
  /** Derived agent mode (plan phase + auto mode). */
  "session:mode": { mode: AgentMode; autoMode: boolean };
  /** Extension list snapshot (per-extension claims + the live command set). */
  "session:extensions": {
    extensions: ExtensionInfo[];
    commands: Array<{ name: string; description: string; hasOptions: boolean }>;
  };
  /** Tool presentation catalog: serializable descriptors (no functions) for every known tool. */
  "session:tool-presentation": { descriptors: ToolPresentationInfo[] };
  /** Pending approvals / `ask_user` derived from the conversation. */
  "session:interaction": SessionInteractionsSnapshot;
  /** Agent-loop progress for the current run (iteration vs budget). */
  "agent:iteration": AgentIterationState;
  /** Background command jobs started by this agent (summary only — no output). */
  "session:jobs": SessionJobsSnapshot;
  /**
   * Child agents (task delegations and internal workers), as the snapshot's `subagents` array.
   *
   * A retained list channel for the same reason `session:jobs` is one: the per-row
   * `subagent:created` / `subagent:destroyed` lifecycle events carry a single id, so a subscriber
   * that re-reads its cached snapshot on them gains and loses nothing off-process — the list had
   * no channel of its own and moved only on a full resync.
   */
  "session:subagents": {
    subagents: AgentSessionSubagentSummary[];
    /**
     * `task` calls still waiting for a concurrency slot, in admission order.
     *
     * Carried HERE rather than as its own retained event: a waiting task is not a row, but it is the
     * same subject (child work) and it has to survive a late subscribe. As a retained `lifecycle`
     * event it made a snapshot look like an append-only fact and consumed that channel's single
     * retained slot.
     */
    queued: QueuedSubagentTask[];
  };
  /** Extension UI notification. */
  "extension:ui": AgentExtensionUiEvent;
  /** Streaming tool output chunk. */
  "tool:chunk": { kind: "chunk"; chunk: StreamingChunk };
  /** Streaming tool output clear. */
  "tool:clear": { kind: "clear"; toolCallId: string };
}

export type AgentEventType = keyof AgentEvents;

export type AgentEventPayload<T extends AgentEventType> = AgentEvents[T];

// ============================================================================
// Envelope + metadata
// ============================================================================

/** Observer dispatch mode; interceptors are declared separately. */
export type AgentEventDispatchMode = "emit";

/**
 * Who may observe an event (extension surface / wildcard delivery).
 *
 * `internal` must state why it is withheld; the default is `observable`.
 */
export type EventVisibility = "observable" | "internal";

/** Declared runtime metadata for one observer event. */
export interface AgentEventMeta {
  /** Dispatch mode (observer events are always `emit`). */
  mode: AgentEventDispatchMode;
  /** `AgentSession` channel this event projects onto, when applicable. */
  channel?: AgentSessionChannel;
  /** Whether the owning scope exposes a retained current value for late subscribers. */
  retained?: boolean;
  /** Extension visibility. Declared beside the event so a new event is classified in one place. */
  visibility: EventVisibility;
}

/**
 * The `channel` a routed event may name, constrained by that event's own payload.
 *
 * `AgentSessionChannelPayloads` is the single source of the channel → payload pairing (it also
 * derives `AgentSessionEvent`), so a channel name is only offered here when the event's payload is
 * assignable to that channel's payload. `AGENT_EVENT_META` is checked against this table, which is
 * what turns a mis-pairing into a compile error.
 *
 * That check is the answer to a real blind spot. `channel` alone is a free string — every channel
 * name type-checks — and the projector's per-case `as` erased the payload side, so routing
 * `session:mcp` to `"plan"` (a valid channel holding the wrong payload type) compiled cleanly and
 * passed all 249 validators. The pairing was the one unstated fact; now it is the stated one.
 *
 * Two channels are exempt, and they are exempt for the same reason — the channel does not carry the
 * event's payload verbatim:
 *  * `lifecycle` carries the `AgentEvent` **envelope** (the branch maps `event`, not
 *    `event.payload`), so a lifecycle event's payload is not the channel payload;
 *  * `mcp` is exempt because the two sides differ in OPTIONALITY, not in shape: the event's `servers`
 *    is optional (a load report may carry only provenance) while the channel's snapshot always has a
 *    list, so the projector defaults it (`servers ?? []`). It passes the rest of the summary through
 *    unchanged — do NOT "re-shape" it back to `{ servers }`: `configPath` / `configLoadedFrom` /
 *    `configSourceKind` / `toolCount` are what let a panel explain an empty list.
 * Whose mis-pairing the projector's `never` exhaustiveness check already catches.
 */
export type AgentEventMetaTable = {
  [K in AgentEventType]:
    | { mode: AgentEventDispatchMode; retained?: boolean; channel?: undefined; visibility: EventVisibility }
    | ChannelRouteRow<AgentEvents[K]>;
};

/**
 * The possible `channel` rows for a payload of type `P`, or `never` when none apply.
 *
 * `P` is a parameter of *this* alias rather than the outer mapped type's index on purpose. Writing the
 * same conditional inline as `AgentEvents[K] extends AgentSessionChannelPayloads[C]` looks
 * equivalent and is not: TypeScript iterates the inner mapped type in order to compute the union, and
 * while it does, the outer `K` is not yet resolvable, so every non-exempt branch collapses to
 * `never` — the constraint then accepts any channel and the check silently does nothing. (Measured:
 * `mcp` → `plan` compiles with the inline form and is rejected with this one.)
 */
type ChannelRouteRow<P> = {
  [C in keyof AgentSessionChannelPayloads]: C extends "lifecycle" | "mcp"
    ? { mode: AgentEventDispatchMode; retained?: boolean; channel: C; visibility: EventVisibility }
    : [P] extends [AgentSessionChannelPayloads[C]]
      ? { mode: AgentEventDispatchMode; retained?: boolean; channel: C; visibility: EventVisibility }
      : never;
}[keyof AgentSessionChannelPayloads];

/** Caller-supplied envelope overrides (defaults derive from the emitting scope). */
export interface AgentEventMetaInput {
  agentId?: string;
  parentId?: string;
  sessionId?: string;
  /**
   * Emission time (epoch ms); the bus stamps `Date.now()` when omitted.
   *
   * The telemetry funnel already builds an envelope (`emitAgentTelemetry`), and dropping its `ts`
   * here made that field dead code while the bus re-stamped a second clock reading.
   */
  ts?: number;
  /**
   * Agent run the event belongs to (absent outside a run). Explicit `null` pins "no run" so the
   * bus does not resolve the live run for an async producer that started while idle.
   *
   * It travels on the envelope so every consumer records the same run identity instead of each
   * keeping its own `setRun`-style state.
   */
  runId?: string | null;
}

export type AgentEvent<T extends AgentEventType = AgentEventType> = {
  [K in T]: {
    type: K;
    /** Epoch ms when the event was emitted. */
    ts: number;
    agentId: string;
    /** For subagent events, the parent agent id. */
    parentId?: string;
    /** Disk/session id when available (not the agent id). */
    sessionId?: string;
    /** Agent run this event belongs to; absent for bootstrap and idle-time events. */
    runId?: string;
    payload: AgentEvents[K];
  };
}[T];

export type AgentEventListener<T extends AgentEventType = AgentEventType> = (event: AgentEvent<T>) => void;
export type AgentEventWildcardListener = (event: AgentEvent) => void;

// ============================================================================
// Bus surface
// ============================================================================

export type { EventInterceptor, InterceptableEvent };

/**
 * Unified event bus. One registry, two dispatch modes.
 *
 * Scoping: `scope(id)` mints a child bus. An event emitted in a scope is
 * delivered to subscribers on that scope and every ancestor scope (the root
 * observes everything; siblings are isolated). Subagent scopes are children of
 * their parent agent scope, so `subagent:*` events up-flow automatically.
 */
export interface AgentEventBus {
  /** Identity of this bus scope. */
  readonly scopeId: string;

  /**
   * Subscribe to one observer event. Retained values replay immediately unless
   * `options.replay` is `false` (for callers that reconcile the initial value
   * themselves per-subscription).
   *
   * `includeParents` widens the RETAINED replay to an ancestor provider only — live delivery is
   * unaffected, because dispatch travels child → ancestors (a child scope never receives a later
   * parent frame).
   */
  on<T extends AgentEventType>(
    type: T,
    listener: AgentEventListener<T>,
    options?: { replay?: boolean; includeParents?: boolean }
  ): () => void;
  /** Subscribe to every observer event in scope (interceptor events excluded). */
  on(type: "*", listener: AgentEventWildcardListener): () => void;
  on(
    type: AgentEventType | "*",
    listener: AgentEventListener | AgentEventWildcardListener,
    options?: { replay?: boolean; includeParents?: boolean }
  ): () => void;

  /**
   * Current retained value for an event, if a provider is registered up the scope chain.
   * Parent scopes are opt-in: a child agent must not inherit a parent's todos/queues merely
   * because it lacks a local provider. Pass `{ includeParents: true }` for an explicit
   * aggregate view.
   */
  retainedValue<T extends AgentEventType>(type: T, options?: { includeParents?: boolean }): AgentEvents[T] | undefined;
  /** Whether a provider is registered for this retained event (see `retainedValue`). */
  hasRetained<T extends AgentEventType>(type: T, options?: { includeParents?: boolean }): boolean;

  /** Emit an observer event. Synchronous, fire-and-forget, errors isolated. */
  emit<T extends AgentEventType>(type: T, payload: AgentEvents[T], meta?: AgentEventMetaInput): void;

  /** Declare a retained current value for an event; returns an unsubscribe. */
  retain<T extends AgentEventType>(type: T, provider: () => AgentEvents[T]): () => void;

  /** Mint a child scope bus. */
  scope(id: string): AgentEventBus;

  /** Dispatch an interceptor event (async, ordered, shared mutable event). */
  intercept<T extends InterceptableEvent>(event: T): Promise<T["defaultReturn"] | undefined>;

  /**
   * Register an interceptor for an exact name or a `prefix:*` pattern. `rank` is the declaring
   * extension's dispatch position; omit it for a non-extension interceptor (order 0, which sorts
   * by `order` first — an extension that declares a POSITIVE order runs after it, despite the
   * maximum `seq` only breaking ties inside one order).
   */
  onIntercept<T extends InterceptableEvent>(
    pattern: string,
    handler: EventInterceptor<T>,
    rank?: DispatchRank
  ): () => void;

  /** Whether any interceptor (in scope chain) matches `name` (fast-path guard). */
  hasInterceptors(name: string): boolean;
}
