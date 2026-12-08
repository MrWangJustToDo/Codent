/**
 * The closed set of interceptor hook names.
 *
 * Observer events are a typed registry (`AGENT_EVENT_META`): a typo in an `observe(type)` argument
 * fails to compile, and a new event has to be declared before anyone can subscribe. Interceptor
 * hooks had neither guarantee, and the failure is the dangerous one: `registerInterceptor` took a
 * bare `string`, so an extension that wrote `tool:befor:run_command` (or a family name this build
 * does not dispatch) registered a handler that could never fire. For a `tool:before:*` guard that
 * is a silent FAIL-OPEN — the code looks like it denies the call and the call runs.
 *
 * So the family names are a closed set here, the per-tool suffix is a template literal, and the
 * runner refuses an unknown hook at registration (it writes a warning naming the known hooks). A
 * JavaScript extension cannot be type-checked, which is exactly why the runtime check exists.
 *
 * A per-tool pattern may end in `*`: `interceptorMatches` treats a trailing `*` as a prefix match,
 * so `tool:before:*` and `tool:before:run_*` are both legitimate registrations.
 *
 * The `*` must be LAST. `interceptorMatches` has no other wildcard form, so `tool:before:*_command`
 * used to pass this check and then never match anything — the same silent fail-open this module
 * exists to prevent, one layer down.
 */

/**
 * Hooks that are a single fixed name (no per-tool suffix).
 *
 * The two session edges and the per-turn edges share one list because they share one contract:
 * a fixed name, dispatched from exactly one place in the run lifecycle.
 *
 * An interceptor point is for a moment that needs a **verdict before** the thing happens —
 * `prompt:submit` is the only one that reads `skip` (the message is refused). Everything a hook can
 * merely OBSERVE does not belong here: the run already emits `agent:stop`, `compaction:*-start` and
 * friends, and an observer subscription (`ctx.events.observe`) is the same moment without a second
 * dispatch call in the controller. That is the difference between "hooks are backed by events" and
 * "hooks are a parallel mechanism" — adding an interceptor name that shadows an existing emission
 * would mean two payloads to keep in step and a controller that calls us out of band.
 *
 * `prompt:submit` does collide with an OBSERVER name, and the pair is deliberate: the observer
 * reports the prompt ROW once it is recorded (`prepareForRun`), while this interceptor fires EARLIER,
 * at admission, and can prevent the row from ever existing. An emit cannot veto — extension
 * observers are synchronous and cannot await a shell command.
 */
export const STATIC_INTERCEPTOR_HOOKS = [
  "before_agent_start",
  "session:bootstrap",
  "session:shutdown",
  "prompt:submit",
] as const;

export type StaticInterceptorHook = (typeof STATIC_INTERCEPTOR_HOOKS)[number];

/**
 * Per-tool hook families; the name after the colon is a tool name (or a `prefix*` pattern).
 *
 * The runtime array is the definition and the type is derived from it, so the config surface
 * (`agent/hooks/types.ts` builds its `event` enum from these two exports) cannot offer a name the
 * runtime refuses, or miss one it dispatches. Writing the names down a second time is the drift this
 * repo's built-in-name rule exists to prevent.
 */
export const TOOL_INTERCEPTOR_FAMILIES = ["tool:before", "tool:after", "tool:error"] as const;

export type ToolInterceptorFamily = (typeof TOOL_INTERCEPTOR_FAMILIES)[number];

export type InterceptorHook = StaticInterceptorHook | `${ToolInterceptorFamily}:${string}`;

const TOOL_HOOK_PATTERN = new RegExp(`^(?:${TOOL_INTERCEPTOR_FAMILIES.join("|")}):`);

/** Whether `value` names a hook the runtime dispatches (the runtime arm of {@link InterceptorHook}). */
export function isInterceptorHook(value: string): value is InterceptorHook {
  if ((STATIC_INTERCEPTOR_HOOKS as readonly string[]).includes(value)) return true;
  const prefix = TOOL_HOOK_PATTERN.exec(value);
  if (!prefix) return false;
  const suffix = value.slice(prefix[0].length);
  if (suffix.length === 0) return false;
  // `interceptorMatches` only understands a TRAILING `*` (prefix match). A `*` anywhere else would
  // register a handler that can never fire — a silent fail-open for a `tool:before:*` guard.
  const body = suffix.endsWith("*") ? suffix.slice(0, -1) : suffix;
  return !body.includes("*");
}

/** Human-readable list for a refusal message. */
export const INTERCEPTOR_HOOK_HELP =
  "before_agent_start, prompt:submit, session:bootstrap, session:shutdown, or " +
  "tool:before|after|error:<tool name> " +
  "(a per-tool name may be a `prefix*` pattern; the `*` must be LAST). " +
  "agent:stop / subagent:stop / compact:before are OBSERVER points (`ctx.events.observe`), not interceptors";
