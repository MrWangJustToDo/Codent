/**
 * Canonical ids of core's built-in extensions.
 *
 * Each extension's `ExtensionAPI.id` and the bootstrap report label/fallback id come from here, so
 * the id a runtime reports for a failed load is the same string the extension declares. Before
 * this list, seven modules wrote `"codent-…"` inline while three exported their own constant and
 * `agent-bootstrap.ts` repeated the literals again; a rename could leave a report naming an id no
 * loaded extension owned.
 */

export const BUILTIN_EXTENSION_IDS = {
  lsp: "codent-lsp",
  skills: "codent-skills",
  memory: "codent-memory",
  jobs: "codent-jobs",
  mcp: "codent-mcp",
  codeMode: "codent-code-mode",
  computerUse: "codent-computer-use",
  imageGeneration: "codent-image-generation",
  hooks: "codent-hooks",
  commitAttribution: "codent-commit-attribution",
} as const;
