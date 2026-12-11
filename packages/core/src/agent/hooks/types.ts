/**
 * The `.agents/hooks.json` contract.
 *
 * A hook is "run this shell command at this lifecycle point" — the declarative half of what used to
 * require writing a TypeScript extension (`ctx.registerInterceptor`). It is config rather than code
 * because the three things people actually want (format after an edit, lint before a commit, refuse
 * a dangerous command) are all one-liners, and asking for a build step to get them means nobody
 * configures them at all.
 *
 * What a hook may NOT do is as load-bearing as what it may:
 *
 * - It can refuse a tool call (`tool:before`, fail-closed) but it has **no approval channel**, so it
 *   can never widen a permission the agent's own policy denied.
 * - Its notes reach the model through `_hookNotes` on `modifiedResult` + a tool-output decorator —
 *   the same seam LSP diagnostics use. That copy is persisted with the result (and in the session
 *   log), so a note stays in the conversation; `present` renderers ignore the extra field.
 * - It runs through the workspace's `CoreEnv` (`runCommand`), so `--remote-env` executes it on the
 *   machine that owns the files, inside the same sandbox the agent's own commands get.
 */

import { z } from "zod";

import { errorMessage } from "../../utils/errors.js";
import { STATIC_INTERCEPTOR_HOOKS, TOOL_INTERCEPTOR_FAMILIES } from "../extension/interceptor-hooks.js";

import type { ObservableExtensionEvent } from "../extension/event-visibility.js";

// ============================================================================
// Budgets
// ============================================================================

/**
 * Hook points that may carry `tools` / `paths` / `commands` filters.
 *
 * The non-tool points are per-turn lifecycle edges, so a tool filter on them is a configuration
 * mistake worth failing loudly rather than silently never matching.
 */
export const HOOK_TOOL_EVENTS = TOOL_INTERCEPTOR_FAMILIES;

/**
 * Config points served by an OBSERVER subscription rather than an interceptor.
 *
 * The runtime already emits these moments, so a hook here adds a listener, not a dispatch call: no
 * controller has to know hooks exist, and there is no second payload to keep in step with the one
 * observers see. They are listed once, here, and `OBSERVER_HOOK_SOURCES` maps each to the event(s)
 * that back it — `validate:hooks-config` asserts every mapped event is actually observable, so a
 * config point can never name a moment nothing emits.
 */
export const OBSERVER_HOOK_POINTS = ["agent:stop", "subagent:stop", "compact:before"] as const;

export type ObserverHookPoint = (typeof OBSERVER_HOOK_POINTS)[number];

/** Which existing event(s) each observer-backed config point listens to. */
export const OBSERVER_HOOK_SOURCES: Record<ObserverHookPoint, readonly ObservableExtensionEvent[]> = {
  // The turn's own stop. A child's stop is delivered on the SAME event (child scopes up-flow to the
  // parent), so `subagent:stop` is a filter on it rather than an event of its own.
  "agent:stop": ["agent:stop"],
  "subagent:stop": ["agent:stop"],
  "compact:before": ["compaction:auto-start", "compaction:manual-start", "compaction:reactive-start"],
};

/**
 * The compaction kind a source event names (`compaction:manual-start` → `manual`), so a hook payload
 * does not carry a second, hand-written kind field.
 */
export function compactionKindFromEvent(type: string): string | undefined {
  const match = /^compaction:(auto|manual|reactive)-start$/.exec(type);
  return match?.[1];
}

/** Every hook point a config entry may name: the interceptor closed set plus the observer points. */
export const HOOK_EVENTS = [
  ...TOOL_INTERCEPTOR_FAMILIES,
  ...STATIC_INTERCEPTOR_HOOKS,
  ...OBSERVER_HOOK_POINTS,
] as const;

export type HookEvent = (typeof HOOK_EVENTS)[number];

/** What a hook does when its command fails or times out. */
export type HookFailurePolicy = "deny" | "warn" | "allow";

/**
 * Default timeout, in ms.
 *
 * Short on purpose: hooks sit on the agent's critical path (a `tool:before` runs before every
 * matching call), and a formatting/lint command that needs more than this is a hook the user should
 * have marked `async` on an observation-only point.
 */
export const HOOK_DEFAULT_TIMEOUT_MS = 5_000;

/**
 * Ceiling for a **gate** (`tool:before`), well under the interceptor chain budget.
 *
 * The event bus bounds a WHOLE interceptor chain at `EXTENSION_CALLBACK_TIMEOUT_MS` (60 s) — not each
 * handler — so a gate allowed to burn 30 s would let two hooks deny every call by timing the chain
 * out. 10 s leaves room for the other interceptors on the same chain.
 */
export const HOOK_GATE_MAX_TIMEOUT_MS = 10_000;

/**
 * Wall-clock budget for ALL `tool:before` entries of one call.
 *
 * They are registered as ONE interceptor, so the bus measures their total against the chain budget
 * (60 s) while `hookTimeoutMs` only bounds a single command. Six matching gates at the 10 s clamp
 * would exhaust the chain, and the bus would then fail the call closed while blaming a handler that
 * never ran. Stopping ourselves at 45 s keeps the verdict ours (a refusal that names the budget) and
 * leaves 15 s for one last gate plus the other interceptors.
 */
export const HOOK_GATE_BUDGET_MS = 45_000;

/** Ceiling for observation-only points (`tool:after`, lifecycle edges). */
export const HOOK_MAX_TIMEOUT_MS = 30_000;

/**
 * Payload budget for the `CODENT_HOOK_PAYLOAD` environment variable.
 *
 * An env var is the only delivery channel that works across POSIX shells, PowerShell and the
 * remote-env boundary without inventing a quoting scheme for each. Tool args/results can be large,
 * so the variable is clamped and the **full** payload is written next to it as a file.
 *
 * 24 KiB, not 32: Windows caps the ENTIRE environment block at 32767 characters, and other
 * variables (PATH, provider keys) already consume part of it. An oversized block makes `spawn`
 * fail, which a `tool:before` gate would then report as a failed (fail-closed) hook.
 */
export const HOOK_PAYLOAD_MAX_BYTES = 24 * 1024;

/** How many entries one file may declare. Bounds the per-event dispatch cost. */
export const HOOK_MAX_ENTRIES = 64;

// ============================================================================
// Schema
// ============================================================================

const TOOL_PATTERN = /^[A-Za-z0-9_:-]+[*]?$/;

/**
 * One hook entry.
 *
 * `event` names the hook POINT and the filters name the target, deliberately split: an earlier
 * design folded the tool into the event (`tool:after:edit_file`) and filtered paths with one
 * ambiguous `match`, which meant `tool:after:*` plus a `.ts$` pattern also fired for `read_file`
 * (it has a `path` too) and ran a formatter on a file nobody edited.
 */
export const hookEntrySchema = z
  .object({
    event: z.enum(HOOK_EVENTS),
    /** Tool names this entry applies to; trailing `*` is a prefix match. Absent = every tool. */
    tools: z.array(z.string().regex(TOOL_PATTERN, "tool names may end in a single trailing `*`")).min(1).optional(),
    /** Regular expression tested against the call's `path` argument (posix relative when resolvable). */
    paths: z.string().min(1).optional(),
    /** Regular expression tested against the call's `command` argument. */
    commands: z.string().min(1).optional(),
    /** Shell command to run. Receives the payload on `CODENT_HOOK_PAYLOAD` / `CODENT_HOOK_PAYLOAD_FILE`. */
    command: z.string().min(1),
    timeoutMs: z.number().int().positive().optional(),
    /** Default: `deny` for `tool:before` (a guard that fails open is not a guard), `warn` elsewhere. */
    onError: z.enum(["deny", "warn", "allow"]).optional(),
    /** Observation-only points may run off the critical path. Never allowed on a gate. */
    async: z.boolean().optional(),
    /**
     * Where the command's output goes.
     *
     * - `result` (default on `tool:after`): appended to the tool result the model sees — the
     *   formatter/tester feedback lands in the SAME turn, as part of the row it belongs to.
     * - `context`: queued into a `registerContextProvider` section, delivered with the next turn's
     *   context. That is the safe channel for every other point, because it never rewrites a message
     *   the wire may already have paired (an assistant `tool_call` must stay adjacent to its result).
     *
     * Absent = log only, except on `tool:after`, where `result` is the whole point.
     */
    inject: z.enum(["result", "context"]).optional(),
    /** Extra environment for the command, merged over the inherited environment. */
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export type HookEntry = z.infer<typeof hookEntrySchema>;

/** The whole file. `version` is required so a future shape can refuse an old file by name. */
export const hooksFileSchema = z
  .object({
    version: z.literal(1),
    hooks: z.array(hookEntrySchema).max(HOOK_MAX_ENTRIES),
  })
  .strict();

/**
 * The file envelope, with entries left unparsed.
 *
 * Used by the loader so ONE malformed entry cannot discard the rest of the file: the envelope check
 * is file-level (`version`, array shape, entry count), then each entry is parsed and reported
 * independently. `hooksFileSchema` remains the all-at-once shape for callers that want it.
 */
export const hooksFileEnvelopeSchema = z
  .object({
    version: z.literal(1),
    hooks: z.array(z.unknown()).max(HOOK_MAX_ENTRIES),
  })
  .strict();

export type HooksFile = z.infer<typeof hooksFileSchema>;

// ============================================================================
// Validation beyond the shape
// ============================================================================

const TOOL_EVENT_SET: ReadonlySet<string> = new Set(HOOK_TOOL_EVENTS);

/**
 * Problems the shape alone cannot catch: filters on the wrong point, a regex that would throw at
 * dispatch time, and a combination whose failure mode is silent.
 *
 * Expressed as a list of messages rather than a zod refinement so the loader can report every
 * problem in one pass — a config with three mistakes should not take three restarts to fix.
 */
export function describeHookProblems(entry: HookEntry, index: number): string[] {
  const problems: string[] = [];
  const at = `hooks[${index}]`;

  if (!TOOL_EVENT_SET.has(entry.event)) {
    if (entry.tools) problems.push(`${at}: \`tools\` only applies to ${HOOK_TOOL_EVENTS.join(" / ")}`);
    if (entry.paths) problems.push(`${at}: \`paths\` only applies to ${HOOK_TOOL_EVENTS.join(" / ")}`);
    if (entry.commands) problems.push(`${at}: \`commands\` only applies to ${HOOK_TOOL_EVENTS.join(" / ")}`);
  }
  if (entry.inject === "result" && entry.event !== "tool:after") {
    problems.push(`${at}: \`inject: "result"\` needs a tool result to attach to (only tool:after has one)`);
  }
  if (entry.event !== "tool:before" && entry.onError === "deny") {
    problems.push(`${at}: \`onError: "deny"\` only applies to tool:before (nothing else can refuse a call)`);
  }
  // `session:shutdown` is the last moment of the session: a queued context section can never be
  // delivered because there is no next turn.
  if (entry.event === "session:shutdown" && hookInjection(entry) === "context") {
    problems.push(`${at}: \`inject: "context"\` cannot be delivered after session:shutdown (no next turn)`);
  }
  if (entry.event === "tool:before" && entry.async === true) {
    problems.push(`${at}: a gate cannot be \`async\` — the verdict would arrive after the call ran`);
  }
  // `async` is honored on `tool:after` / `tool:error` / `before_agent_start` (fire-and-forget
  // observation) and the observer-backed points (already off-path). Anywhere else the caller must
  // await a verdict or a note, so accepting the flag would silently ignore it.
  const asyncHonored =
    entry.event === "tool:after" ||
    entry.event === "tool:error" ||
    entry.event === "before_agent_start" ||
    (OBSERVER_HOOK_POINTS as readonly string[]).includes(entry.event);
  if (entry.async === true && !asyncHonored) {
    problems.push(
      `${at}: \`async\` only applies to tool:after, tool:error, before_agent_start and the observer points (${OBSERVER_HOOK_POINTS.join(" / ")})`
    );
  }
  // A `result` note rides the phase that produced it; an async hook returns after that phase, so the
  // note would be dropped instead of delivered.
  if (entry.async === true && hookInjection(entry) === "result") {
    problems.push(`${at}: \`async\` cannot deliver \`inject: "result"\` — use \`inject: "context"\``);
  }
  for (const [field, pattern] of [
    ["paths", entry.paths],
    ["commands", entry.commands],
  ] as const) {
    if (!pattern) continue;
    try {
      new RegExp(pattern);
    } catch (error) {
      problems.push(`${at}: \`${field}\` is not a valid regular expression (${errorMessage(error)})`);
    }
  }
  return problems;
}

/** Where a resolved hook's output goes (see the `inject` schema field). */
export function hookInjection(entry: HookEntry): "result" | "context" | "none" {
  if (entry.inject) return entry.inject;
  return entry.event === "tool:after" ? "result" : "none";
}

/** The failure policy a resolved hook uses, with the fail-closed default for gates. */
export function hookFailurePolicy(entry: HookEntry): HookFailurePolicy {
  if (entry.onError) return entry.onError;
  return entry.event === "tool:before" ? "deny" : "warn";
}

/** The timeout a resolved hook uses, clamped per point so one entry cannot starve the chain. */
export function hookTimeoutMs(entry: HookEntry): number {
  const ceiling = entry.event === "tool:before" ? HOOK_GATE_MAX_TIMEOUT_MS : HOOK_MAX_TIMEOUT_MS;
  const requested = entry.timeoutMs ?? HOOK_DEFAULT_TIMEOUT_MS;
  return Math.min(ceiling, requested);
}
