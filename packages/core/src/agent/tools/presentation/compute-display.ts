import {
  TOOL_CANCELLED_MESSAGE,
  isCancelledOutputMarker,
  isSyntheticCancelOutput,
  syntheticCancelMessage,
} from "../../../runtime-types/abort.js";
import { formatExtensionDeniedOutput, isExtensionDeniedOutput } from "../../../runtime-types/tool-denial.js";
import { isBareToolErrorResult } from "../../../runtime-types/tool-error.js";
import {
  TRUNCATED_TOOL_CALL_SUMMARY,
  interruptedToolMessage,
  isInterruptedToolOutput,
} from "../../../runtime-types/tool-truncation.js";
import { isBuiltinToolName } from "../catalog/tool-names.js";

import { getBuiltinToolPresentation } from "./builtin.js";

import type { ToolDisplayPayload } from "./types.js";

function nonEmpty(value: string | null | undefined): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/**
 * Renderers run inside the agent loop now, so a renderer that throws (or returns
 * nonsense) must never take the run down: a tool's display payload is cosmetic, the
 * tool result itself is not.
 */
function safe<T>(render: () => T): T | undefined {
  try {
    return render();
  } catch {
    return undefined;
  }
}

/**
 * Render a tool call's display payload — **once, at completion**, in core.
 *
 * Hosts read the result off the tool-call part (`part.display`), so nothing about how
 * a tool looks has to be reachable in the host process: remote CoreEnv / Agent Session
 * and extension hosts get the same strings as the local CLI.
 *
 * `text` is the tool's **own** renderer (`present.text`, the old `toUI` contract). For an
 * EXTENSION tool that string *is* the row result. A built-in may also declare `text` (session
 * search/read, tree, memory, LSP) — there it is the full-display body only. That is a deliberate
 * boundary: a built-in whose body is a host-owned block (`run_command` and friends, `detailed`) or
 * that owns no result block ships NO text, so the payload cannot duplicate a detailed block. A host
 * that needs the local body calls `formatToolOutput` (in-process), not `part.display`.
 * `row-rules.ts` decides the row from tool identity for built-ins, and from the presence of
 * `present.text` for extension tools (for an extension, that string is its whole result). `summary` comes from
 * `present.summary` only — for a built-in, the resolver merges the built-in table's formatter, so
 * there is no second name-keyed summary switch here. `label` is the tool's declarative input label.
 *
 * Deterministic by construction: every renderer is a pure function of the stored
 * output / parsed input (see {@link ToolPresentation}), so the payload can be persisted
 * with the session and replayed without changing the prompt prefix.
 */
export function computeToolDisplay(
  name: string,
  output: unknown,
  input?: unknown,
  resolvePresentation: (name: string) => ReturnType<typeof getBuiltinToolPresentation> = getBuiltinToolPresentation,
  /**
   * Whether a built-in formatter owns this name, i.e. the live implementation is core's own.
   *
   * Defaults to `true` (the pre-existing name-keyed behaviour) for callers that cannot tell — a
   * remote replay, a test. The host passes its exact implementation predicate; an unregistered
   * name answers false there, which keeps a historical row's own `text` instead of dropping it.
   */
  isCoreImplementation: (name: string) => boolean = () => true
): ToolDisplayPayload | undefined {
  if (!name) return undefined;

  // A CANCEL is a shared shape, not a tool's output: the framework settles every interrupted call
  // with the same marker, so the row must say "cancelled" for EVERY tool. Handled before the error
  // short-circuit (the marker carries `success: false`) and before the name-keyed formatter, which
  // is the only other place that knew how to render it.
  if (isSyntheticCancelOutput(output)) return { text: syntheticCancelMessage(output) };

  // An interruption marker is the same kind of shared shape: the call never produced a result, so
  // its display is the notice (and the "interrupted" summary), never a name-keyed renderer reading
  // fields that are not there. Handled before the error short-circuit (the marker is
  // `success: false`), because an empty display left remote/ACP hosts with the raw marker JSON.
  if (isInterruptedToolOutput(output)) {
    return { text: interruptedToolMessage(output), summary: TRUNCATED_TOOL_CALL_SUMMARY };
  }

  // An extension's refusal is the same class of shared shape: `denied` is the marker, not any
  // tool's output schema. It also carries `success: false`, so without this branch it fell into
  // the error short-circuit below and every host that reads only `part.display` (remote / ACP)
  // got an empty body while the in-process formatter rendered "Denied: …".
  //
  // Order note: `formatToolOutput` checks denied BEFORE interrupted, this function checks it after.
  // The markers are mutually exclusive, so the two agree today; keep them adjacent in meaning and
  // re-check both when a third shared marker appears.
  if (isExtensionDeniedOutput(output)) {
    return { text: formatExtensionDeniedOutput(output) };
  }

  // A failed call is rendered by the error path (the part's `errorText`), never by the
  // tool's success-shaped renderers: `{ error: "denied by user" }` used to summarize as
  // "updated" / "applied" / "saved", and that wrong text is persisted with the session.
  //
  // A tool that caught its OWN abort is the exception: it carries `success: false` plus a real
  // result (`run_command` includes the stdout produced before the stop). Blanking it here made
  // the cross-process display lose output the local formatter still showed.
  //
  // An EXTENSION tool is the second exception, for a different reason: its `present.text` is its
  // ONLY cross-process result channel (a host that reads `part.display` never runs the tool's
  // renderer, and the built-in formatter is keyed by NAME so a host must not use it here). Dropping
  // the payload left every extension failure showing "Tool error" with an empty body — the one
  // place the reason was written was the renderer we had just skipped. Built-ins keep the old rule:
  // their success-shaped text would describe a failure as a success, and their local formatter
  // already renders the failure properly.
  const carriesCancelMarker = isCancelledOutputMarker(output);
  const present = safe(() => resolvePresentation(name));
  // The name-only rule is right for a built-in and wrong for an extension that SHADOWS one: its
  // `present.text` is still the only result channel a host reading `part.display` has, and the
  // built-in formatter a host would otherwise fall back to is not the live implementation.
  const builtinImplementation = isBuiltinToolName(name) && isCoreImplementation(name);
  if (isErrorOutput(output) && !carriesCancelMarker && (isBareToolErrorResult(output) || builtinImplementation)) {
    return undefined;
  }

  // Only the SYNTHETIC framework payload is replaced wholesale: it carries no output at all (the
  // tool never returned). A tool that caught its own abort DOES have output, and its own `text`
  // renderer is what renders it — see {@link isSyntheticCancelOutput}.
  const text = safe(() => present?.text?.(output));
  const summary = safe(() => present?.summary?.(output)) ?? undefined;
  const label = safe(() => present?.label?.(input)) ?? undefined;

  const display: ToolDisplayPayload = {};
  const body = nonEmpty(text);
  if (body) display.text = body;
  const head = nonEmpty(summary);
  if (head) display.summary = head;
  if (label) display.label = label;

  // A cancel marker with partial output and no renderer of its own: say what happened rather than
  // returning an empty payload that leaves the row blank cross-process.
  if (carriesCancelMarker && !display.text && !display.summary) {
    display.text = TOOL_CANCELLED_MESSAGE;
    display.summary = "cancelled";
  }

  return Object.keys(display).length > 0 ? display : undefined;
}

/**
 * Whether the stored output is a failure report (as opposed to a normal result).
 *
 * `{ error }` alone is the framework's error shape and has nothing to render. An `error` field
 * ALONGSIDE a payload is not: MCP/extension tools legitimately return `{ error, content }`, and
 * blanking them here made the local body and the cross-process `part.display` disagree.
 *
 * `ok: false` / `success: false` still count: every built-in uses those flags to mean "the
 * success-shaped renderers have nothing truthful to say" (a failed edit still carries `path`).
 * A tool that carries business data in those fields should declare `isError` in its schema rather
 * than widening this check.
 */
function isErrorOutput(output: unknown): boolean {
  if (isBareToolErrorResult(output)) return true;
  if (typeof output !== "object" || output === null) return false;
  const record = output as { isError?: unknown; ok?: unknown; success?: unknown };
  return record.isError === true || record.ok === false || record.success === false;
}
