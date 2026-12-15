/**
 * Input-aware approval policy for the built-in workspace mutation tools.
 *
 * CoreEnv's filesystem is already workspace-scoped (writes outside the workspace and its writable
 * roots are denied by the host), so the approval gate is not the workspace boundary. It only
 * exists to pause destructive or trust-sensitive modifications. Requiring an answer for every
 * routine `edit_file` in normal mode turned normal work into a stream of prompts — and made the
 * gated declaration redundant with the fs boundary.
 *
 * Policy:
 * - `edit_file` — allow ordinary in-workspace edits;
 * - `write_file` — allow creating/updating a new file, but ask when `overwrite: true` is requested;
 * - `delete_file` — always ask;
 * - any mutation of a trust-sensitive path (`.env*`, `.git/`, hook/MCP/model/LSP config, project
 *   extensions) — always ask.
 *
 * A malformed call with no path keeps the declarative ask rather than approving an uninspected
 * target. The policy is only applied to the seeded built-in tools; an extension shadowing one of
 * these names keeps its own declarative gate.
 */

import { toPosixPath } from "../../utils/posix-path.js";
import { BUILTIN_TOOL_NAMES } from "../tools/catalog/tool-names.js";

import type { ToolAuthorizationDecision } from "./authorize-tool-call.js";

/** The slice of a workspace-mutation call that decides its approval verdict. */
export interface MutationApprovalInput {
  toolName: string;
  path?: string;
  overwrite?: boolean;
}

const MUTATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  BUILTIN_TOOL_NAMES.editFile,
  BUILTIN_TOOL_NAMES.writeFile,
  BUILTIN_TOOL_NAMES.deleteFile,
]);

/**
 * Paths whose modification can affect trust, execution or credentials rather than ordinary source.
 *
 * Checked by suffix against a slash-normalized path, so a relative spelling (`./.agents/hooks.json`),
 * an absolute path, or a `..` traversal still matches. `.git` is matched as a path segment so
 * `.gitignore` stays an ordinary source file.
 */
const SENSITIVE_PATHS = [
  // Command execution / server configuration.
  ".agents/hooks.json",
  ".agents/mcp.json",
  ".mcp.json",
  ".codent/hooks.json",
  ".lsp.json",
  // Provider credentials / endpoints.
  ".agents/config/models.json",
] as const;

const SENSITIVE_PREFIXES = [
  // Project extensions are executable code loaded into the host process.
  ".agents/extension",
] as const;

/** Whether `toolName` is one of the built-in workspace mutation tools. */
export function isWorkspaceMutationToolName(toolName: string): boolean {
  return MUTATION_TOOL_NAMES.has(toolName);
}

/** Extract the fields that decide a mutation approval from the parsed tool input. */
export function parseMutationApprovalInput(toolName: string, args: unknown): MutationApprovalInput | undefined {
  if (!isWorkspaceMutationToolName(toolName)) return undefined;
  if (!args || typeof args !== "object" || Array.isArray(args)) return { toolName };
  const record = args as Record<string, unknown>;
  const path = typeof record.path === "string" && record.path.length > 0 ? record.path : undefined;
  return {
    toolName,
    ...(path ? { path } : {}),
    ...(record.overwrite === true ? { overwrite: true } : {}),
  };
}

/**
 * Normalize a path for policy matching: forward slashes, no `.` segments, collapsed `..` segments.
 * This is a lexical policy check only; the host filesystem remains the containment authority.
 */
function normalizePolicyPath(inputPath: string): string {
  const raw = toPosixPath(inputPath);
  const absolute = raw.startsWith("/") || /^[A-Za-z]:\//.test(raw);
  const segments: string[] = [];
  for (const segment of raw.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else if (!absolute) {
        segments.push("..");
      }
      continue;
    }
    segments.push(segment);
  }
  return segments.join("/");
}

/** Whether modifying `inputPath` touches a trust-sensitive file or executable config directory. */
export function isSensitiveMutationPath(inputPath: string): boolean {
  const normalized = normalizePolicyPath(inputPath);
  if (!normalized) return false;

  const segments = normalized.split("/");
  if (segments.includes(".git")) return true;

  const basename = segments[segments.length - 1] ?? "";
  // `.envrc` is shell code sourced by direnv; `.env*` carries local secrets.
  if (basename === ".env" || basename === ".envrc" || basename.startsWith(".env.")) return true;

  // Wrap so an exact path and a path nested under an absolute prefix match the same way.
  const wrapped = `/${normalized}/`;
  for (const sensitivePath of SENSITIVE_PATHS) {
    if (wrapped.includes(`/${sensitivePath}/`)) return true;
  }
  for (const sensitivePrefix of SENSITIVE_PREFIXES) {
    if (wrapped.includes(`/${sensitivePrefix}/`)) return true;
  }
  return false;
}

/**
 * The authorization verdict for one built-in workspace mutation call, or undefined when the
 * declarative requirement should stand unchanged.
 */
export function evaluateMutationApproval(input: MutationApprovalInput): ToolAuthorizationDecision | undefined {
  if (input.toolName === BUILTIN_TOOL_NAMES.deleteFile) {
    return {
      action: "ask",
      source: "mutation-policy",
      reason: "Deleting a file requires approval",
    };
  }

  // Only edit_file / write_file are auto-approvable. Keep malformed calls declarative (fail closed).
  if (!input.path) return undefined;

  if (isSensitiveMutationPath(input.path)) {
    return {
      action: "ask",
      source: "mutation-policy",
      reason: `Editing sensitive path "${input.path}" requires approval`,
    };
  }

  if (input.toolName === BUILTIN_TOOL_NAMES.writeFile && input.overwrite === true) {
    return {
      action: "ask",
      source: "mutation-policy",
      reason: "Overwriting an existing file requires approval",
    };
  }

  return { action: "allow", source: "mutation-policy" };
}
