/**
 * Shared glob pattern and search-result helpers for `glob` and `grep`.
 *
 * These used to live partly in `glob-tool.ts` and partly at the bottom of
 * `search-command.ts`. Both tools need the same brace expansion and path
 * normalization, and neither tool should own the other's implementation.
 */

import { toPosixPath } from "../../../../../utils/posix-path.js";

import type { CoreEnv } from "../../../../../env";

/**
 * Hard ceiling on ONE brace expansion, independent of the caller's own limit.
 *
 * Expansion is a cartesian product over model-controlled text, so the cost is paid BEFORE a caller
 * can inspect the result: `{a..t}` repeated six times is 20^6 strings. `max` bounds the frontier
 * while it is built (a single group with 100k alternatives is refused by the same check), so a
 * pathological pattern can never allocate more than ~max entries.
 *
 * Exported because callers must REFUSE an `overflowed` expansion rather than search with a prefix
 * of it: a prefix is a silently wrong answer, not a smaller one (`glob` states the failure, `grep`
 * does the same for `include`).
 */
export const MAX_BRACE_EXPANSIONS = 1024;

export interface BraceExpansion {
  patterns: string[];
  /** More alternatives existed than `max` allowed; `patterns` is a prefix, not the whole set. */
  overflowed: boolean;
}

/**
 * Expand simple brace groups in a glob (`*.{ts,tsx}` → `*.ts`, `*.tsx`).
 *
 * Neither `fd --glob`, `find -path`, `grep --include`, nor `rg --glob` performs
 * brace expansion itself, so callers must do it before handing a pattern to the
 * command. Nested groups are resolved iteratively; malformed/unclosed braces stay literal.
 */
export function expandBraceGlobs(pattern: string, max: number = MAX_BRACE_EXPANSIONS): BraceExpansion {
  const groupRe = /\{([^{}]+)\}/;
  const pending = [pattern];
  const expanded: string[] = [];
  while (pending.length > 0) {
    if (pending.length + expanded.length > max) return { patterns: expanded, overflowed: true };
    const current = pending.shift()!;
    const match = groupRe.exec(current);
    if (!match) {
      expanded.push(current);
      continue;
    }
    const full = match[0];
    const alternatives = match[1].split(",");
    // Check the group BEFORE materializing it: one group is itself unbounded.
    if (pending.length + expanded.length + alternatives.length > max) {
      return { patterns: expanded, overflowed: true };
    }
    const index = current.indexOf(full);
    for (const alt of alternatives) {
      pending.push(current.slice(0, index) + alt + current.slice(index + full.length));
    }
  }
  return { patterns: expanded, overflowed: false };
}

/**
 * Convert a glob into a `find -path` pattern.
 *
 * `find -path` treats `*` as matching `/` too, so a double-star slash segment can be
 * collapsed to a single `*` instead of the old star-slash rewrite. The resulting pattern
 * is only a coarse command-side filter; {@link filterGlobOutput} applies the exact
 * segment-aware glob semantics.
 */
export function findPathPattern(pattern: string): string {
  return pattern
    .replace(/\/\*\*\//g, "/*")
    .replace(/^\*\*\//, "*")
    .replace(/\/\*\*$/g, "/*")
    .replace(/\*\*/g, "*");
}

/**
 * Convert path-separator backslashes to `/` while preserving glob escapes.
 *
 * `src\*.ts` is ambiguous: on Windows the backslash is a separator, while `a\*b.ts`
 * means a literal star. We preserve a backslash before a glob metacharacter (escape
 * semantics) and normalize every other backslash as a separator.
 */
function normalizeGlobSeparators(pattern: string, rootPath?: string): string {
  // On Windows a backslash is overwhelmingly a path separator. Treat it as such there;
  // the escape-preserving branch is for POSIX patterns.
  if (rootPath?.includes("\\")) return toPosixPath(pattern);
  return pattern.replace(/\\(?![*?[\]{}()!+@\\])/g, "/");
}

/** Escape one non-pattern character for a JavaScript regular expression. */
function escapeRegexChar(char: string): string {
  return /[.*+?^${}()|[\]\\]/.test(char) ? `\\${char}` : char;
}

/**
 * Convert the supported glob subset to a segment-aware regular expression.
 *
 * `*` must not cross `/`; only `**` may. `find -path` treats `*` as crossing `/`,
 * so it cannot be the final authority for a one-level path glob.
 */
export function globToRegExp(pattern: string): RegExp {
  let source = "^";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === "\\") {
      // Backslash escapes the next glob metacharacter (`a\*b.ts`, `\[slug\].tsx`).
      i += 1;
      if (i < pattern.length) source += escapeRegexChar(pattern[i]!);
      else source += "\\\\";
    } else if (char === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        if (pattern[i + 1] === "/") {
          i += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else if (char === "[") {
      const end = pattern.indexOf("]", i + 1);
      if (end === -1) {
        source += "\\[";
      } else {
        const body = pattern.slice(i + 1, end);
        source += body.startsWith("!") ? `[^${body.slice(1)}]` : `[${body}]`;
        i = end;
      }
    } else {
      source += escapeRegexChar(char);
    }
  }
  return new RegExp(`${source}$`);
}

/** Whether a workspace root uses Windows path semantics (backslashes or a drive letter). */
export function isWindowsRootPath(rootPath?: string): boolean {
  if (!rootPath) return false;
  return rootPath.includes("\\") || /^[A-Za-z]:[\\/]/.test(rootPath);
}

/** Fold path case only on a Windows workspace root. */
function foldPathCase(rootPath: string | undefined, value: string): string {
  return isWindowsRootPath(rootPath) ? value.toLowerCase() : value;
}

/** Normalize a command-output path to the part relative to the search root. */
function relativeToSearchPath(file: string, searchPath: string, rootPath?: string): string {
  let normalized = workspaceRelativePath(file, rootPath);
  const root = workspaceRelativePath(searchPath, rootPath);
  if (root && root !== ".") {
    const foldedFile = foldPathCase(rootPath, normalized);
    const foldedRoot = foldPathCase(rootPath, root);
    if (foldedFile === foldedRoot) return "";
    if (foldedFile.startsWith(`${foldedRoot}/`)) normalized = normalized.slice(root.length + 1);
  }
  return normalized;
}

/**
 * Strip the workspace root (and trailing/`./` noise) from a path, retaining Windows case folding.
 *
 * One helper for `relativeToSearchPath`, `isWithinSearchPath` and the search policy's segment
 * calculation: each previously re-implemented the prefix strip and drifted on Windows/root edge cases.
 */
export function workspaceRelativePath(value: string, rootPath?: string): string {
  const normalize = (v: string): string => toPosixPath(v).replace(/\/+$/, "").replace(/^\.\//, "");
  let normalized = normalize(value);
  if (!rootPath) return normalized;
  const workspaceRoot = normalize(rootPath);
  const fold = (v: string) => foldPathCase(rootPath, v);
  if (workspaceRoot === "") {
    // Root is "/" — every absolute path is workspace-relative.
    return normalized.startsWith("/") ? normalized.slice(1) : normalized;
  }
  if (fold(normalized) === fold(workspaceRoot)) return ".";
  if (fold(normalized).startsWith(`${fold(workspaceRoot)}/`)) {
    normalized = normalized.slice(workspaceRoot.length + 1);
  }
  return normalized;
}

/**
 * Whether a command-result path actually lies under the search root.
 *
 * `git grep` (and `find`) take several pathspecs as a UNION, so an `include` glob passed beside
 * the search path widens the result set to the whole repository: `git grep -- '*.ts' 'src'`
 * returns `other/b.ts` too. The JS-side include filter only tests the basename, so it kept those
 * rows. Callers apply this containment test before the glob filter so an explicit `path` still
 * decides the scope, exactly like ripgrep's `--glob` + path pair.
 */
export function isWithinSearchPath(file: string, searchPath: string, rootPath?: string): boolean {
  const normalized = workspaceRelativePath(file, rootPath);
  const root = workspaceRelativePath(searchPath, rootPath);
  if (!root || root === ".") return true;
  // Windows compares paths case-insensitively. `resolveSearchPath` folds case for its traversal
  // guard but returns the caller's spelling, so an absolute `path` whose drive/segment case differs
  // from `rootPath` used to fail this prefix check and silently drop every result.
  const foldedRoot = foldPathCase(rootPath, root);
  const fold = (value: string) => foldPathCase(rootPath, value);
  const foldedFile = fold(normalized);
  return foldedFile === foldedRoot || foldedFile.startsWith(`${foldedRoot}/`);
}

/**
 * Test one command-result path against a caller-defined glob.
 *
 * `rootPath` converts an absolute `searchPath` (and an absolute result) to workspace-relative
 * form before comparing; callers that already normalize result paths pass {@link CoreEnv.rootPath}.
 */
export function matchesGlobPath(file: string, searchPath: string, pattern: string, rootPath?: string): boolean {
  const raw = normalizeGlobSeparators(pattern, rootPath);
  const rootAnchored = raw.startsWith("./");
  const normalizedPattern = rootAnchored ? raw.slice(2) : raw;
  const relative = relativeToSearchPath(file, searchPath, rootPath);
  if (relative === "." || relative === "") return false;
  const candidate =
    !rootAnchored && !normalizedPattern.includes("/") ? (relative.split("/").pop() ?? relative) : relative;
  return globToRegExp(normalizedPattern).test(candidate);
}

/** Normalize a caller's `exclude` value for both command-side and JS-side filtering. */
export function normalizeExcludePattern(exclude: string): string {
  return toPosixPath(exclude).replace(/^\.\//, "").replace(/\/+$/, "");
}

/**
 * Whether a result path is covered by an `exclude` value.
 *
 * A bare name (`vendor`, `*.log`) matches any path segment; a path pattern is relative to the
 * search root, but also matches at any depth so fd/find cannot disagree with the JS filter.
 */
export function matchesExcludePath(file: string, searchPath: string, exclude: string, rootPath?: string): boolean {
  if (!exclude) return false;
  const relative = relativeToSearchPath(file, searchPath, rootPath);
  if (!relative || relative === ".") return false;
  const pattern = normalizeExcludePattern(exclude);
  if (!pattern) return false;
  const direct = globToRegExp(pattern);
  if (direct.test(relative)) return true;
  if (!pattern.includes("/") && relative.split("/").some((segment) => direct.test(segment))) return true;
  const depthTolerant = pattern.startsWith("**/") ? pattern : `**/${pattern}`;
  return globToRegExp(depthTolerant).test(relative);
}

/**
 * Normalize a search-tool result path to a workspace-relative POSIX path without `./`.
 * Both `find`/`fd` and `grep`/`rg` emit different prefixes for the same file depending
 * on the search root; the model and UI should see one form.
 */
export function normalizeSearchPath(file: string, env: CoreEnv): string {
  return workspaceRelativePath(file, env.rootPath) || ".";
}

/** Filter command output down to the requested glob (and apply the output cap). */
export function filterGlobOutput(
  output: string,
  pattern: string,
  searchPath: string,
  count: number,
  env: CoreEnv,
  exclude?: string
): string {
  return output
    .split("\n")
    .map((line) => line.replace(/\r$/, ""))
    .filter((line) => line.length > 0)
    .filter((file) => matchesGlobPath(file, searchPath, pattern, env.rootPath))
    .filter((file) => !exclude || !matchesExcludePath(file, searchPath, exclude, env.rootPath))
    .slice(0, count)
    .map((file) => normalizeSearchPath(file, env))
    .join("\n");
}
