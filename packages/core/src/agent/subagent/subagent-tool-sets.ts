/**
 * Tool-set policy for exploration subagents: which tools are withheld, and which the default set
 * contains.
 *
 * Lives under `agent/subagent/` because it is subagent policy, not tool-runtime policy. It used to
 * sit at `agent/tools/runtime/tool-sets.ts`, which made the generic tool runtime import the
 * subagent tool set (a same-layer reverse edge the layer guard cannot see — it only checks
 * cross-layer edges), and a `getReadOnlyTanStackToolNames()` alias hid the `subagent` word from
 * that import line.
 */

import { resolveApprovalRequirement } from "../approval/approval-requirement.js";
import { BUILTIN_TOOL_NAMES } from "../tools/catalog/tool-names.js";

import type { ToolsRecord } from "../tools/catalog/tool-set.js";

/** Tools withheld from exploration subagents (the read-only set is `SUBAGENT_READ_ONLY_TOOL_NAMES`). */
export const SUBAGENT_EXCLUDED_TOOL_NAMES: ReadonlySet<string> = new Set([
  BUILTIN_TOOL_NAMES.writeFile,
  BUILTIN_TOOL_NAMES.editFile,
  BUILTIN_TOOL_NAMES.deleteFile,
  BUILTIN_TOOL_NAMES.task,
  BUILTIN_TOOL_NAMES.todo,
  BUILTIN_TOOL_NAMES.askUser,
  BUILTIN_TOOL_NAMES.createPlan,
  BUILTIN_TOOL_NAMES.updatePlan,
  BUILTIN_TOOL_NAMES.completePlan,
  BUILTIN_TOOL_NAMES.listSkills,
  BUILTIN_TOOL_NAMES.loadSkill,
]);

/**
 * Refuse a toolset a subagent cannot run.
 *
 * A child has no approval responder and no client-tool host: an approval-gated or host-answered call
 * parks the run forever, and the parent only ever sees a bare `incomplete`. Checked where an override
 * replaces the factory's read-only set (`spawnSubagent`); the default explore set has neither shape.
 *
 * A tool with no server `execute` is host-answered. `ManagedAgent.isClientTool` cannot answer this:
 * it is name-gated to the BUILT-IN client set, so a caller-supplied client tool would look like
 * ordinary server work. The tool object itself is the identity.
 */
export function assertSubagentRunnableTools(tools: ToolsRecord): void {
  const unrunnable = Object.keys(tools).filter((name) => {
    const tool = tools[name] as { execute?: unknown } | undefined;
    return resolveApprovalRequirement(tool).requiresApproval || typeof tool?.execute !== "function";
  });
  if (unrunnable.length === 0) return;
  throw new Error(
    `Subagent tools cannot require approval or a client answer (no responder exists): ${unrunnable.join(", ")}`
  );
}
