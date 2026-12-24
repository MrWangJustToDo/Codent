/**
 * Input-aware approval policy for the built-in workspace mutation tools.
 *
 * CoreEnv's filesystem is already workspace-scoped (writes outside the workspace and its writable
 * roots are denied by the host), so the approval gate is not the workspace boundary. It only
 * exists to pause destructive or trust-sensitive modifications. Requiring an answer for every
 * routine `edit_file` in normal mode turned normal work into a stream of prompts — and made the
 * gated declaration redundant with the fs boundary.
 *
 * Policy in normal mode (auto/active plan mode bypass these approval prompts):
 * - `edit_file` — allow ordinary in-workspace edits;
 * - `write_file` — allow creating/updating a new file, but ask when `overwrite: true` is requested;
 * - `delete_file` — always ask;
 * - any mutation of a trust-sensitive path (`.env*`, `.git/`, hook/MCP/model/LSP config, project
 *   extensions) — always ask.
 *
 * A malformed call with no path, a host without symlink-resolution capability, or a degraded
 * lexical echo returns an explicit `ask` rather than falling through to the declarative requirement.
 * These verdicts keep unverified, sensitive, destructive and overwrite calls gated in normal mode;
 * they are approval requests, not explicit denials. The authorization service skips this prompt-only
 * analysis in auto/active plan mode. The policy is only applied to the seeded built-in tools; an
 * extension shadowing one of these names keeps its own declarative gate.
 */

import { defaultPath, getEnv, hasCoreEnv } from "../../env";
import { hasParentTraversal, joinUnnormalizedPath, pathIsWithin } from "../../utils/path-containment.js";
import { toPosixPath, toPosixPathKey } from "../../utils/posix-path.js";
import { MODELS_CONFIG_PATH } from "../../utils/workspace-paths.js";
import { DEFAULT_EXTENSION_DIR } from "../extension/paths.js";
import { PROJECT_HOOKS_PATH, USER_HOOKS_PATH } from "../hooks/config.js";
import { DEFAULT_MCP_CONFIG_PATH } from "../mcp/config.js";
import { BUILTIN_TOOL_NAMES } from "../tools/catalog/tool-names.js";

import type { ToolAuthorizationDecision } from "./authorize-tool-call.js";
import type { ResolvedCoreEnv } from "../../env";

/** The slice of a workspace-mutation call that decides its approval verdict. */
export interface MutationApprovalInput {
  toolName: string;
  path?: string;
  overwrite?: boolean;
  /**
   * Workspace env used to resolve symlinks. Optional for callers/tests that only exercise the
   * lexical policy; production callers should pass the runtime's own env (the ambient fallback is
   * only a compatibility path).
   */
  coreEnv?: ResolvedCoreEnv;
}

const MUTATION_TOOL_NAMES: ReadonlySet<string> = new Set([
  BUILTIN_TOOL_NAMES.editFile,
  BUILTIN_TOOL_NAMES.writeFile,
  BUILTIN_TOOL_NAMES.deleteFile,
]);

/**
 * Authoritative paths for trust-sensitive config files/directories.
 *
 * Checked by suffix against a slash-normalized path, so a relative spelling
 * (`./.agents/hooks.json`), an absolute path, or a `..` traversal still matches. `.git` is matched
 * as a path segment so `.gitignore` stays an ordinary source file. Constants are imported from
 * their owning modules where exported so the policy cannot drift from the loader; the models
 * path is composed from the shared data-dir constant because the models layer is not an allowable
 * value-import target for the approval layer.
 */
const SENSITIVE_PATHS = [
  // Command execution / server configuration.
  PROJECT_HOOKS_PATH,
  DEFAULT_MCP_CONFIG_PATH,
  ".mcp.json",
  USER_HOOKS_PATH,
  ".lsp.json",
  // Provider credentials / endpoints.
  MODELS_CONFIG_PATH,
] as const;

const SENSITIVE_PREFIXES = [
  // Project extensions are executable code loaded into the host process.
  DEFAULT_EXTENSION_DIR,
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
  // Compare case-insensitively: Windows and default macOS filesystems resolve `.ENV` / `.GIT` to
  // the same sensitive target as `.env` / `.git`.
  const normalized = normalizePolicyPath(inputPath).toLowerCase();
  if (!normalized) return false;

  const segments = normalized.split("/");
  if (segments.includes(".git")) return true;

  const basename = segments[segments.length - 1] ?? "";
  // `.envrc` is shell code sourced by direnv; `.env*` carries local secrets.
  if (basename === ".env" || basename === ".envrc" || basename.startsWith(".env.")) return true;

  // Wrap so an exact path and a path nested under an absolute prefix match the same way.
  const wrapped = `/${normalized}/`;
  for (const sensitivePath of SENSITIVE_PATHS) {
    if (wrapped.includes(`/${sensitivePath.toLowerCase()}/`)) return true;
  }
  for (const sensitivePrefix of SENSITIVE_PREFIXES) {
    if (wrapped.includes(`/${sensitivePrefix.toLowerCase()}/`)) return true;
  }
  return false;
}

interface ResolvedRealTarget {
  path?: string;
  /** Resolution failed (host refusal / error) — callers fail closed. */
  failed: boolean;
  /** The host has no realpath capability (or a remote client degraded to lexical echo). */
  unsupported: boolean;
}

/**
 * Resolve the REAL target of a mutation path so a symlink cannot redirect a policy-approved normal-mode edit to
 * a sensitive file (e.g. `docs/notes.ts -> .agents/hooks.json`; atomic write follows the link).
 *
 * Missing tails are tolerated by walking up to the deepest existing ancestor whose realpath the
 * host can resolve. Any other resolution failure (a containment refusal for an escape, a host
 * error), a missing realpath capability, or a degraded lexical echo returns `failed`/`unsupported`;
 * callers fail closed and ask instead of claiming the path was verified.
 */
async function resolveRealMutationTarget(
  inputPath: string,
  env: ResolvedCoreEnv | undefined
): Promise<ResolvedRealTarget> {
  if (!env?.fs?.realpath) return { failed: false, unsupported: true };
  // Bind once: some hosts' realpath reads `this`, and the old destructured call lost it.
  const realpath = env.fs.realpath.bind(env.fs);
  const path = env.path ?? defaultPath;
  const rootPath = env.rootPath;
  if (typeof rootPath !== "string" || rootPath.length === 0) return { failed: false, unsupported: true };

  // Resolve the workspace root through realpath too (a workspace opened through a symlink must
  // still match its real children) and reuse the same containment rule for every real target.
  const resolveReal = async (target: string): Promise<string | undefined> => {
    try {
      const value = await realpath(target);
      if (typeof value !== "string" || !path.isAbsolute(value)) return undefined;
      return path.normalize(value);
    } catch {
      return undefined;
    }
  };
  // Resolve the workspace root through realpath lazily: only a candidate outside the lexical root
  // needs the real-root comparison (a workspace opened through a symlink still matches its real
  // children), so the common case costs one realpath call.
  let realRoot: string | undefined;
  const containment = async (candidate: string): Promise<ResolvedRealTarget> => {
    const normalized = path.normalize(candidate);
    if (pathIsWithin(rootPath, normalized, path)) return { path: normalized, failed: false, unsupported: false };
    realRoot ??= (await resolveReal(rootPath)) ?? path.normalize(rootPath);
    return pathIsWithin(realRoot, normalized, path)
      ? { path: normalized, failed: false, unsupported: false }
      : { failed: true, unsupported: false };
  };

  const absolute = path.isAbsolute(inputPath) ? path.normalize(inputPath) : path.resolve(rootPath, inputPath);
  if (!pathIsWithin(rootPath, absolute, path)) return { failed: true, unsupported: false };
  const rootKey = toPosixPathKey(path.normalize(rootPath));
  const absoluteKey = toPosixPathKey(absolute);

  // `..` after a symlink (`link/../secret`) must be realpath-resolved from the RAW spelling:
  // lexical normalization drops `link/..` and can miss the symlink's real target. Any failure
  // (including a missing target) fails closed.
  if (hasParentTraversal(inputPath)) {
    const rawAbsolute = path.isAbsolute(inputPath)
      ? inputPath
      : joinUnnormalizedPath(rootPath, inputPath, path.getSep());
    let rawReal: string | undefined;
    try {
      rawReal = await realpath(rawAbsolute);
    } catch {
      return { failed: true, unsupported: false };
    }
    if (typeof rawReal !== "string" || !path.isAbsolute(rawReal)) {
      return { failed: false, unsupported: true };
    }
    return containment(rawReal);
  }

  // Probe with a workspace-relative spelling first: a pre-capability remote server echoes its input
  // back unchanged, so a relative probe comes back relative (detectable degradation); a working host
  // resolves it to an absolute path.
  const relativeProbe = absoluteKey === rootKey ? "." : absoluteKey.slice(rootKey.length + 1);
  try {
    const first = await realpath(relativeProbe);
    if (typeof first !== "string" || !path.isAbsolute(first)) {
      return { failed: false, unsupported: true };
    }
    // A workspace-internal symlink pointing outside the workspace is an escape: the mutation
    // policy must ask rather than relying on the fs layer to refuse the write later.
    return containment(first);
  } catch (error) {
    const code = (error as { code?: unknown } | null | undefined)?.code;
    if (code !== "not_found" && code !== "ENOENT") return { failed: true, unsupported: false };
  }

  let current = absolute;
  const missing: string[] = [];
  for (let depth = 0; depth < 64; depth += 1) {
    try {
      const raw = await realpath(current);
      if (typeof raw !== "string" || !path.isAbsolute(raw)) {
        return { failed: false, unsupported: true };
      }
      const real = path.normalize(raw);
      const target = missing.length === 0 ? real : path.join(real, ...missing.slice().reverse());
      return containment(target);
    } catch (error) {
      const code = (error as { code?: unknown } | null | undefined)?.code;
      if (code === "not_found" || code === "ENOENT") {
        const parent = path.dirname(current);
        if (parent === current) return { failed: true, unsupported: false };
        missing.push(path.basename(current));
        current = parent;
        continue;
      }
      return { failed: true, unsupported: false };
    }
  }
  return { failed: true, unsupported: false };
}

/**
 * The authorization verdict for one built-in workspace mutation call, or undefined when the
 * declarative requirement should stand unchanged.
 *
 * Async because symlink resolution is a host filesystem call; the authorization pipeline already
 * wraps the result in an async `analyzeMutation` stage, so the return value is awaited there.
 */
export async function evaluateMutationApproval(
  input: MutationApprovalInput
): Promise<ToolAuthorizationDecision | undefined> {
  if (input.toolName === BUILTIN_TOOL_NAMES.deleteFile) {
    return {
      action: "ask",
      source: "mutation-policy",
      reason: "Deleting a file requires approval",
    };
  }

  // Only edit_file / write_file with a concrete path are auto-approvable. A malformed call with no
  // usable path is an explicit ask (fail closed when normal-mode analysis runs).
  if (!input.path) {
    return {
      action: "ask",
      source: "mutation-policy",
      reason: "Cannot verify a workspace mutation without a path; approval required",
    };
  }

  let sensitive = isSensitiveMutationPath(input.path);
  let unresolved = false;
  if (!sensitive) {
    const env = input.coreEnv ?? (hasCoreEnv() ? getEnv() : undefined);
    const real = await resolveRealMutationTarget(input.path, env);
    if (real.failed || real.unsupported) unresolved = true;
    else if (real.path && isSensitiveMutationPath(real.path)) sensitive = true;
  }

  if (sensitive) {
    return {
      action: "ask",
      source: "mutation-policy",
      reason: `Editing sensitive path "${input.path}" requires approval`,
    };
  }

  if (unresolved) {
    return {
      action: "ask",
      source: "mutation-policy",
      reason: `Cannot verify the target of "${input.path}" (symlink resolution unavailable); approval required`,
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
