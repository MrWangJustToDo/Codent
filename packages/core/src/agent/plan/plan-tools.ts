import { DISCOVERY_TOOL_NAME } from "@tanstack/ai";

import { BUILTIN_TOOL_NAMES, isBuiltinToolName, MCP_TOOL_PREFIX } from "../tools/catalog/tool-names.js";
import { getBuiltinToolPresentation } from "../tools/presentation/builtin.js";

import type { ModeState } from "../mode/mode-state.js";
import type { ToolsRecord } from "../tools/catalog/tool-set.js";

/**
 * Tools withheld while planning or ready that do NOT write the workspace, each with its reason.
 *
 * The workspace-mutating half is DERIVED from the tool's own declaration
 * ({@link isWorkspaceEditingTool} — `present.category === "edits"`, or no category at all) rather than
 * listed here, so an editing tool cannot become available in plan mode by arriving under a name
 * nobody remembered to add:
 * `code_rewrite` was exactly that — a built-in that edits in place with `dry_run: false` and appeared
 * on no list. What remains below needs a different rule, and each entry says which:
 *
 * - `kill_command` — background-job control. It does not touch the workspace (it is a `commands`
 *   tool like `run_command`); it is withheld because an unattended background job has no UI to control
 *   it, the same reason `run_command`'s `run_in_background` is refused while planning.
 *
 * `task` stays available: subagents are already read-only (Claude/Cursor-style explore).
 */
export const PLAN_MODE_EXCLUDED_NON_EDIT_TOOL_NAMES: ReadonlySet<string> = new Set([BUILTIN_TOOL_NAMES.killCommand]);

/**
 * Whether a tool edits the workspace, by its own declaration.
 *
 * Read from the presentation registry, which is what makes this cover every source of tools —
 * built-ins, the LSP extension's tools, and any future editing tool — without a second list.
 *
 * **An undeclared tool is treated as editing.** `present` is optional on extension tools, so a
 * third-party write tool that declares nothing used to return `false` here and run during
 * planning/ready. Plan mode is a safety boundary, so unknown effects fail closed; an extension
 * that is genuinely read-only declares its presentation (and therefore becomes visible to the UI
 * as well).
 *
 * **A declaration without `category` is also undeclared for this question.** `present` is field-wise
 * optional, and `category` was documented as a fold bucket only — which is how a third-party tool ends
 * up declaring `present: { keepRow: true }` and nothing else. Testing
 * `presentation.category === "edits"` alone made that shape read as read-only and bypass the
 * boundary — the opposite of the rule above, with the same consequence.
 */
export function isWorkspaceEditingTool(toolName: string, resolve = getBuiltinToolPresentation): boolean {
  // The engine's synthesized discovery tool is not a tool of this workspace at all: it is not in
  // `ToolsRecord`, so it declares no presentation, and the fail-closed rule below ("undeclared =
  // editing") would block it during planning/ready. That made every lazy tool (background output,
  // memory, skills, LSP) advertised but unreachable in exactly the read-only phases where they are
  // useful — a fail-closed rule applied to a name that can never write.
  if (toolName === DISCOVERY_TOOL_NAME) return false;
  const presentation = resolve(toolName);
  if (!presentation) return true;
  // An absent `category` is "undeclared effects", not "read-only": the field is optional on
  // extension tools and was documented as a fold bucket, so its absence carries no evidence.
  return presentation.category === undefined || presentation.category === "edits";
}

/** Plan authoring tools — only offered while planning/ready. */
export const PLAN_AUTHORING_TOOL_NAMES: ReadonlySet<string> = new Set([
  BUILTIN_TOOL_NAMES.createPlan,
  BUILTIN_TOOL_NAMES.updatePlan,
]);

/** Plan completion — only offered while in retro. */
export const PLAN_COMPLETION_TOOL_NAMES: ReadonlySet<string> = new Set([BUILTIN_TOOL_NAMES.completePlan]);

export function isMcpToolName(name: string): boolean {
  return name.startsWith(MCP_TOOL_PREFIX);
}

/** Build exclude set for {@link resolveToolsRecord} during planning/ready. */
export function getPlanModeToolExcludeSet(tools: ToolsRecord, resolve = getBuiltinToolPresentation): Set<string> {
  const exclude = new Set(PLAN_MODE_EXCLUDED_NON_EDIT_TOOL_NAMES);
  for (const name of Object.keys(tools)) {
    // Derived from the same predicate the execution gate uses (`isPlanModeForbiddenTool`), so the
    // offered set and the denied set cannot drift: adding an exclusion class in one place used to
    // offer the model a tool the pipeline then refused.
    if (isPlanModeForbiddenTool(name, resolve)) exclude.add(name);
  }
  return exclude;
}

/** Whether plan mode withholds `toolName` — every editing tool, the named exceptions, and MCP. */
export function isPlanModeForbiddenTool(toolName: string, resolve = getBuiltinToolPresentation): boolean {
  return (
    isWorkspaceEditingTool(toolName, resolve) ||
    PLAN_MODE_EXCLUDED_NON_EDIT_TOOL_NAMES.has(toolName) ||
    isMcpToolName(toolName)
  );
}

/**
 * Defense-in-depth check before tool execution.
 * Returns an error message when the call must be skipped, else null.
 *
 * Takes the mode read surface rather than the controller: availability is a projection of the mode
 * (which tools the phase withholds), and the phase is read once per call.
 */
export function getPlanModeToolBlockReason(
  modeState: ModeState | null | undefined,
  toolName: string,
  args: unknown,
  resolve = getBuiltinToolPresentation,
  isIncumbentTool: (name: string) => boolean = isBuiltinToolName
): string | null {
  const availability = modeState?.toolAvailability();
  if (!availability) return null;

  // A tool the phase withholds is denied even if the model calls it directly (the offered list
  // already excludes it): retro hides plan authoring, planning/ready hide completion.
  if (availability.hiddenTools.has(toolName)) {
    return `Plan mode: "${toolName}" is not available during ${availability.phase}.`;
  }

  if (!availability.restrictsMutations) return null;

  if (isPlanModeForbiddenTool(toolName, resolve)) {
    return `Plan mode: "${toolName}" is blocked while planning. Use /mode execute after the plan is ready.`;
  }

  if (isIncumbentTool(toolName) && toolName === BUILTIN_TOOL_NAMES.runCommand) {
    // run_command itself is NOT blocked here — it goes through the unified
    // needsApproval + command-safety approval rules (read-only auto-approve,
    // write/external paths ask the user y/n). Only background jobs are still
    // blocked while planning (no UI to control an unattended background job).
    if (
      args &&
      typeof args === "object" &&
      "run_in_background" in args &&
      (args as { run_in_background?: boolean }).run_in_background === true
    ) {
      return "Plan mode: background run_command is blocked while planning.";
    }
  }

  return null;
}
