import { isBuiltinToolName, type BuiltinToolName } from "../catalog/tool-names.js";

import { inlineSummaryForOutput } from "./format/inline-summary.js";

import type { ToolActivityCategory, ToolPresentation } from "./types.js";

/**
 * Built-in fallback table: presentation for tools that do not declare their own
 * metadata — a process that renders without having created the tools (a remote host
 * before the snapshot catalog lands), a third-party tool reusing a built-in name, or
 * a unit test. In-repo tools declare `present` at their definition site, and the
 * `validate:tool-presentation` script asserts the two agree, so this table can never
 * drift into a second source of truth.
 *
 * Migrated out of `packages/app/src/utils/tool-activity-summary.ts` (`TOOL_BUCKET`)
 * and `packages/app/src/utils/tool-display.ts` (keep-row / detailed sets).
 */
export interface BuiltinPresentationEntry {
  category: ToolActivityCategory;
  /** Completed rows never fold (interactive / structured results). */
  keepRow?: boolean;
  /** Detailed result block in full display. */
  detailed?: boolean;
  /** The host supplies the result. */
  clientSide?: boolean;
  /** The result renderer handles failure outputs itself (see ToolPresentation.handlesErrors). */
  handlesErrors?: boolean;
}

// Keyed by the built-in name union, not `string`: a rename in `BUILTIN_TOOL_NAMES` becomes a
// compile error here instead of a silently missing fallback descriptor.
export const BUILTIN_PRESENTATION: Partial<Record<BuiltinToolName, BuiltinPresentationEntry>> = {
  // File / resource inspection.
  read_file: { category: "reads" },
  list_file: { category: "reads" },
  tree: { category: "reads" },
  // LSP inspection (read-like queries).
  lsp_definition: { category: "reads" },
  lsp_references: { category: "reads" },
  lsp_hover: { category: "reads" },
  lsp_symbols: { category: "reads" },
  code_overview: { category: "reads" },
  // Memory / skill / past-conversation retrieval.
  memory_read: { category: "reads" },
  load_skill: { category: "reads" },
  session_read: { category: "reads" },

  // State / file mutation.
  edit_file: { category: "edits" },
  write_file: { category: "edits" },
  delete_file: { category: "edits" },
  lsp_rename: { category: "edits" },
  code_rewrite: { category: "edits" },
  memory_write: { category: "edits" },
  generate_image: { category: "edits", handlesErrors: true },

  // Discovery / searching.
  grep: { category: "searches" },
  glob: { category: "searches" },
  websearch: { category: "searches" },
  webfetch: { category: "searches" },
  lsp_diagnostics: { category: "searches" },
  lsp_completions: { category: "searches" },
  lsp_code_actions: { category: "searches" },
  ast_search: { category: "searches" },
  session_search: { category: "searches" },
  memory_list: { category: "searches" },
  list_skills: { category: "searches" },
  discover_tools: { category: "searches" },

  // Shell / code execution.
  run_command: { category: "commands", detailed: true },
  get_command_output: { category: "commands", detailed: true },
  kill_command: { category: "commands", detailed: true },
  execute_typescript: { category: "commands" },

  // Computer use. Declared here rather than left to fall through: `isWorkspaceEditingTool` treats an
  // unknown category as workspace-editing (fail closed), which withheld the screenshot tool from plan
  // mode even though it is read-only — and left `computer`'s withholding to "no descriptor found"
  // instead of to a declaration.
  computer_screenshot: { category: "reads", keepRow: true },
  computer: { category: "edits" },

  // Delegation.
  task: { category: "tasks", detailed: true },

  // Structured / interactive results (row is the message).
  ask_user: { category: "other", keepRow: true, detailed: true, clientSide: true },
  todo: { category: "other", keepRow: true, detailed: true },
  complete_plan: { category: "other", keepRow: true, detailed: true },
  create_plan: { category: "other" },
  update_plan: { category: "other" },
  // Subagent marker: structured ("summary phase unlocked"), but it does NOT own a row — it has no
  // `text`/`keepRow`, so compact display folds it like any other body-less tool.
  begin_summary: { category: "other" },
};

export function builtinPresentationNames(): string[] {
  return Object.keys(BUILTIN_PRESENTATION);
}

/**
 * The complete descriptor for a built-in name.
 *
 * The row flags come from the table above and the header summary from the same module's formatter
 * set, so a built-in's presentation has ONE owner. `summary` used to be applied by a second
 * name-keyed switch inside `compute-display`, which meant a host resolving the descriptor could not
 * render the header at all.
 */
export function getBuiltinToolPresentation(name: string): ToolPresentation | undefined {
  if (!isBuiltinToolName(name)) return undefined;
  const entry = BUILTIN_PRESENTATION[name];
  if (!entry) return undefined;
  return {
    ...entry,
    summary: (output) => inlineSummaryForOutput(output, name) ?? undefined,
  };
}
