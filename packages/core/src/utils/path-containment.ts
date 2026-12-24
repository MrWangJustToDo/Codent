/**
 * Shared lexical path-containment primitives.
 *
 * Several layers answer the same questions about paths — is this path inside the workspace,
 * does it contain a `..` segment, and how do I join a raw spelling for realpath? They each used to
 * carry a private copy (mutation approval, shell command analysis, search path validation, prompt
 * imports, LSP URI rendering), and the copies disagreed about separators, trailing slashes and
 * Windows case folding. These helpers are the single definition; callers keep their own error
 * policy (ask / deny / FileError), only the comparison is shared.
 */

import { toPosixPathKey } from "./posix-path.js";

/** The slice of a host `path` helper these utilities need. */
export interface ContainmentPathLike {
  normalize?(value: string): string;
  getSep?(): string;
}

/** Whether a root uses Windows path semantics (backslashes or a drive letter). */
export function isWindowsRootPath(rootPath?: string): boolean {
  if (!rootPath) return false;
  return rootPath.includes("\\") || /^[A-Za-z]:[\\/]/.test(rootPath);
}

/** True when a path spelling contains a `..` segment (either separator). */
export function hasParentTraversal(input: string): boolean {
  return /(^|[\\/])\.\.([\\/]|$)/.test(input);
}

/**
 * Join `base` and `input` without lexical normalization, preserving `..` segments so a realpath
 * resolves the raw spelling (`link/..` follows the symlink before collapsing).
 */
export function joinUnnormalizedPath(base: string, input: string, sep: string): string {
  if (input === "") return base;
  if (base === "") return input;
  const baseEndsWithSeparator = base.endsWith("/") || base.endsWith("\\");
  return baseEndsWithSeparator ? `${base}${input}` : `${base}${sep}${input}`;
}

/**
 * Strip `prefix` from an already-forward-slash value.
 *
 * Inputs are expected in the shared POSIX key form; trailing separators are ignored (`"/"` acts
 * as the empty root prefix). Returns `""` when the values match, the relative remainder without a
 * leading slash when `value` lives beneath `prefix`, or `undefined` when it is outside. `foldCase`
 * lowers both sides before comparing while slicing the original value, so a Windows path keeps the
 * caller's casing.
 */
export function relativePathUnderPrefix(value: string, prefix: string, foldCase = false): string | undefined {
  const trim = (input: string): string => (input === "/" ? "" : input.replace(/\/+$/, ""));
  const normalizedValue = trim(value);
  const normalizedPrefix = trim(prefix);
  const foldedValue = foldCase ? normalizedValue.toLowerCase() : normalizedValue;
  const foldedPrefix = foldCase ? normalizedPrefix.toLowerCase() : normalizedPrefix;
  if (foldedValue === foldedPrefix) return "";
  if (foldedValue.startsWith(`${foldedPrefix}/`)) return normalizedValue.slice(normalizedPrefix.length + 1);
  return undefined;
}

/**
 * Express an absolute path relative to `root`, or `undefined` when it is outside it.
 *
 * Uses the shared POSIX key form and the Windows-root case rule. `"."` is returned for the root
 * itself, matching the LSP/tree renderers that previously sliced prefixes by hand (and misclassified
 * `/repo-other/a.ts` as inside `/repo`).
 */
export function relativePathFromRoot(value: string, root: string): string | undefined {
  const normalizedRoot = toPosixPathKey(root);
  const remainder = relativePathUnderPrefix(toPosixPathKey(value), normalizedRoot, isWindowsRootPath(root));
  return remainder === undefined ? undefined : remainder || ".";
}

/**
 * Whether `child` is `parent` itself or lives beneath it.
 *
 * Both paths are canonicalized through the host path helper (when provided) and compared in the
 * shared POSIX key form. Windows roots fold case because their filesystems resolve `.ENV` and
 * `.env` to the same file; pass `foldCase` explicitly to override that default.
 */
export function pathIsWithin(
  parent: string,
  child: string,
  path: ContainmentPathLike = {},
  options: { foldCase?: boolean } = {}
): boolean {
  const foldCase = options.foldCase ?? path.getSep?.() === "\\";
  const canonical = (value: string): string => {
    const normalized = path.normalize ? path.normalize(value) : value;
    const key = toPosixPathKey(normalized);
    return foldCase ? key.toLowerCase() : key;
  };
  return relativePathUnderPrefix(canonical(child), canonical(parent)) !== undefined;
}
