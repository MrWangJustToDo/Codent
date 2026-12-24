/**
 * Workspace-relative path normalization shared by hooks and search tools.
 *
 * They had two same-named implementations that had already drifted (Windows case folding and the
 * root `/` special case existed only on the search side), so a `paths` regex and a command-output
 * filter could disagree about the same file. One definition now owns both shapes.
 */

import { toPosixPath } from "./posix-path.js";

/** Whether a workspace root uses Windows path semantics (backslashes or a drive letter). */
export function isWindowsRootPath(rootPath?: string): boolean {
  if (!rootPath) return false;
  return rootPath.includes("\\") || /^[A-Za-z]:[\\/]/.test(rootPath);
}

/** Fold path case only on a Windows workspace root. */
export function foldWorkspacePathCase(rootPath: string | undefined, value: string): string {
  return isWindowsRootPath(rootPath) ? value.toLowerCase() : value;
}

function normalizeRelativeInput(value: string): string {
  return toPosixPath(value).replace(/\/+$/, "").replace(/^\.\//, "");
}

/**
 * Strip `root` from an already-normalized path, returning `"."` for the root itself, the relative
 * path when inside it, or `undefined` when outside. ONE strip rule for both entry points above.
 */
function stripWorkspaceRoot(value: string, root: string, rootPath?: string): string | undefined {
  const foldedValue = foldWorkspacePathCase(rootPath, value);
  const foldedRoot = foldWorkspacePathCase(rootPath, root);
  if (foldedValue === foldedRoot) return ".";
  if (foldedValue.startsWith(`${foldedRoot}/`)) return value.slice(root.length + 1);
  return undefined;
}

/** Strip the workspace root from an already-resolved/posix path, retaining Windows case folding. */
export function workspaceRelativePathValue(value: string, rootPath?: string): string {
  const normalized = normalizeRelativeInput(value);
  if (!rootPath) return normalized;
  const workspaceRoot = normalizeRelativeInput(rootPath);
  if (workspaceRoot === "") {
    // Root is "/" — every absolute path is workspace-relative, and the root itself is ".".
    if (normalized === "" || normalized === ".") return ".";
    return normalized.startsWith("/") ? normalized.slice(1) || "." : normalized;
  }
  const stripped = stripWorkspaceRoot(normalized, workspaceRoot, rootPath);
  if (stripped !== undefined) return stripped || ".";
  return normalized;
}

/**
 * Resolve `target` against the workspace root and strip the root off when it lies inside it.
 *
 * A path that does not resolve under the root keeps its posix form rather than being dropped: a hook
 * that names `~/.codent` explicitly should still match what the tool was asked to touch.
 */
export function workspaceRelativePathForTarget(
  path: { normalize: (value: string) => string; resolve: (root: string, target: string) => string },
  rootPath: string,
  target: string
): string {
  const root = toPosixPath(path.normalize(rootPath)).replace(/\/+$/, "");
  const absolute = toPosixPath(path.resolve(rootPath, target));
  if (root === "") {
    // Root is "/" (normalized to "" by the trailing-slash trim).
    if (absolute === "/" || absolute === "" || absolute === ".") return ".";
    return absolute.startsWith("/") ? absolute.slice(1) || "." : absolute;
  }
  const stripped = stripWorkspaceRoot(absolute, root, rootPath);
  if (stripped !== undefined) return stripped || ".";
  return toPosixPath(target);
}
