import { defaultPath } from "../../../../../env";
import { ExecutionError, FileError } from "../../../../../env/types.js";
import { splitDisplayLines } from "../../../../../utils/display-lines.js";
import { toPosixPathKey } from "../../../../../utils/posix-path.js";

import type { CoreEnv } from "../../../../../env";

/**
 * One execution-error rule for every search binary (`rg`/`git grep`/`grep`, `fd`/`git`/`find`).
 *
 * A killed process is always an error — even when it printed a partial stdout prefix — because
 * returning that prefix as the answer lets the model mistake an interrupted search for a complete
 * one. If the run signal aborted, the error code is `aborted`; otherwise it is `timeout`. A
 * buffer-ceiling truncation is `unknown` consistently across both tools (it is not a timeout and
 * not a complete result). Returns null for a normal process result.
 */
export function searchProcessFailure(
  binary: string,
  result: { killed?: boolean; truncated?: boolean },
  signal?: AbortSignal
): ExecutionError | null {
  if (result.killed) {
    return signal?.aborted
      ? new ExecutionError("aborted", `"${binary}" was stopped with the run`)
      : new ExecutionError("timeout", `${binary} was killed before it produced a complete result`);
  }
  if (result.truncated) {
    return new ExecutionError("unknown", `${binary} output was truncated before it produced a complete result`);
  }
  return null;
}

/**
 * Legacy (`runCommand`) counterpart of {@link searchProcessFailure}: `CommandResult` carries no
 * `killed`/`truncated` flags, so the signals available are the run signal and a missing / negative
 * / timeout exit status. A partial stdout from that state must not be returned as a complete answer.
 * `missing` is checked before the null-exit timeout because a launch failure (`spawn … ENOENT`)
 * may report `exitCode: null` with stderr evidence; that must fall through to the next candidate.
 */
export function legacySearchProcessFailure(
  binary: string,
  result: { exitCode: number | null | undefined },
  signal?: AbortSignal,
  options: { missing?: boolean } = {}
): ExecutionError | null {
  if (signal?.aborted) {
    return new ExecutionError("aborted", `"${binary}" was stopped with the run`);
  }
  if (options.missing === true) return null;
  if (result.exitCode == null || result.exitCode < 0 || result.exitCode === 124) {
    return new ExecutionError("timeout", `${binary} was killed before it produced a complete result`);
  }
  return null;
}

/** Default command timeout in ms */
export const SEARCH_COMMAND_TIMEOUT = 30_000;

/**
 * Byte ceiling for captured search output.
 *
 * Truncation to the requested entry count happens after capture, so without a ceiling a
 * search over a huge tree would buffer everything before discarding most of it.
 *
 * Applied against the UTF-8 byte size, not JS string length: `"é".length` is 1 but its UTF-8
 * size is 2, so a `.length` comparison would let a multi-byte-heavy result through at up to
 * several times this ceiling.
 */
export const SEARCH_OUTPUT_BYTE_LIMIT = 4 * 1024 * 1024;

/**
 * Exit codes meaning "the shell could not find the command binary".
 *
 * POSIX shells use 127. cmd.exe uses 9009 for "is not recognized as an internal or external
 * command". 127 is also what a host adapter should report for a Node spawn failure
 * (`err.code === "ENOENT"`) — and that is the case that matters most here, because `ENOENT` is
 * a *string* code: an adapter that coerces it to `1` produces a value no detector can
 * recognise, which is exactly how the fallback silently stopped being reachable.
 */
export const COMMAND_NOT_FOUND_CODES = new Set([127, 9009]);

/** Whether an exit code means "binary not found" on any platform. */
export function isCommandNotFound(exitCode: number | null | undefined): boolean {
  return typeof exitCode === "number" && COMMAND_NOT_FOUND_CODES.has(exitCode);
}

/**
 * Evidence that a failed launch was "binary absent" rather than "ran and failed".
 *
 * Deliberately narrow. An earlier version matched `no such file or directory`, which any tool
 * emits about a missing *input* file — so a genuine failure inside `find` looked like a
 * missing `find`. Only messages that name the executable are matched:
 *
 * - a Node spawn failure: `spawn rg ENOENT`
 * - a shell's own report: `sh: 1: rg: not found`, `rg: command not found`,
 *   `'rg' is not recognized as an internal or external command`
 */
const MISSING_BINARY_EVIDENCE =
  /\b(ENOENT|EACCES)\b|command not found|is not recognized as an internal or external|:\s*not found\b/i;

export function looksLikeMissingBinary(exitCode: number | null | undefined, stderr: string): boolean {
  // `null` means "no exit status" (a kill or a failed launch). Only explicit binary-absence evidence
  // in stderr (e.g. `spawn rg ENOENT`) counts; a bare null stays a killed/unknown run, never a
  // silent fallthrough.
  if (exitCode === null || exitCode === undefined) return MISSING_BINARY_EVIDENCE.test(stderr);
  if (isCommandNotFound(exitCode)) return true;
  // A successful process is not a missing binary, whatever its stderr mentions (a tool may print
  // a warning containing "not found" about an input path). Only a failed launch is evidence.
  if (exitCode === 0) return false;
  return MISSING_BINARY_EVIDENCE.test(stderr);
}

/**
 * Truncate captured output to at most `count` lines, in-process.
 *
 * Replaces the previous `| head -n <count>` shell pipeline. Doing this in JS is what lets
 * the search tools run without a shell, which is the only way to stay shell-agnostic — a
 * pipeline valid in bash is a parse error in PowerShell. Also drops a single trailing
 * empty line so the boundary matches `head`'s output for a trailing newline.
 */
export function truncateLines(output: string, count: number): string {
  if (count <= 0) return "";
  return splitDisplayLines(output, { normalizeCrlf: false, dropTrailingEmpty: true }).slice(0, count).join("\n");
}

/**
 * POSIX-quote one argument for the legacy shell path.
 *
 * Reached only when the host cannot execute with an argv vector — a remote environment on a
 * server that predates the exec-file route. That makes this a compatibility shim, so it
 * keeps the POSIX assumption the previous implementation already made. It must not
 * reintroduce a `pipefail` prefix, stderr redirection, or a `head` pipeline: truncation
 * stays in JS on every path so the shell is never responsible for correctness.
 */
export function quoteForShell(arg: string): string {
  if (/^[A-Za-z0-9_\-./=]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Resolve a search tool's caller-supplied `path` against the workspace root and reject escapes.
 *
 * The search tools spawn external binaries (`fd`/`find`, `rg`/`grep`, `tree`) that read the
 * filesystem directly, so they never pass through `CoreEnv.fs` and its traversal guard
 * (`resolvePath` in the Node adapter). Without a check here, `grep { path: "/etc" }` or
 * `path: "../../.."` reads outside the workspace with no approval — these are auto-approved
 * read-only tools. This restates the same rule the fs layer already enforces, for the one
 * path that bypasses it.
 *
 * Resolution is anchored to {@link CoreEnv.rootPath}, never `process.cwd()`: on a host whose
 * cwd differs from the workspace root (server `ROOT_PATH`, `codent acp --cwd`, a remote env) a
 * default `"."` must mean the workspace root, not wherever the process happens to be. The
 * comparison folds to a canonical forward-slash key ({@link toPosixPathKey}) so a Windows
 * separator cannot produce a false verdict — the same rule `containsPath` uses.
 *
 * Returns the caller's original path string (relative stays relative), so the binary's output
 * paths remain root-relative exactly as before; only the `cwd` handed to the spawn anchors
 * resolution to the root. When the host exposes `fs.realpath`, the real path is also required
 * to stay inside the real workspace root (a lexical check alone cannot see a symlink).
 * Throws the fs layer's traversal error ({@link FileError} `permission_denied`) on an escape,
 * so callers surface one error shape.
 */
export async function resolveSearchPath(coreEnv: CoreEnv, inputPath: string | undefined): Promise<string> {
  const path = coreEnv.path ?? defaultPath;
  // Keep a legitimate path whose name starts/ends with a space; only fall back to the
  // workspace root when the value is missing or contains no non-whitespace characters.
  const raw = inputPath && inputPath.trim().length > 0 ? inputPath : ".";
  const resolved = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(coreEnv.rootPath, raw);
  // A Windows host compares paths case-insensitively, so a case-only difference from the root is
  // the same place rather than an escape. The separator is the one synchronous platform signal a
  // `CoreEnvPath` exposes (`pathe`/POSIX report "/"), and it mirrors the fold in `@codent/node`'s
  // fs gate. Folding is permissive only for this guard: the value returned — and searched — stays
  // the caller's own string.
  const foldCase = path.getSep() === "\\" ? (p: string) => p.toLowerCase() : (p: string) => p;
  const rootKey = foldCase(toPosixPathKey(path.normalize(coreEnv.rootPath)));
  const resolvedKey = foldCase(toPosixPathKey(resolved));

  // A raw path containing `..` must be resolved by realpath BEFORE lexical normalization: `link/..`
  // follows the symlink first, so normalizing `link/../x` to `x` hides an escape. No realpath
  // capability (or a failed/missing target) fails closed for such paths.
  const hasParentTraversal = /(^|[\\/])\.\.([\\/]|$)/.test(raw);
  if (hasParentTraversal) {
    const fsRealpath = coreEnv.fs.realpath;
    if (!fsRealpath) {
      throw new FileError(
        "permission_denied",
        `Path traversal blocked: "${raw}" cannot be verified (realpath unavailable)`,
        raw
      );
    }
    const sep = path.getSep();
    const rawAbsolute = path.isAbsolute(raw)
      ? raw
      : coreEnv.rootPath.endsWith("/") || coreEnv.rootPath.endsWith("\\")
        ? `${coreEnv.rootPath}${raw}`
        : `${coreEnv.rootPath}${sep}${raw}`;
    let realRaw: string;
    let realRootRaw: string;
    try {
      realRaw = await fsRealpath(rawAbsolute);
      realRootRaw = await fsRealpath(path.normalize(coreEnv.rootPath));
    } catch {
      throw new FileError("permission_denied", `Path traversal blocked: "${raw}" cannot be resolved`, raw);
    }
    if (!path.isAbsolute(realRaw) || !path.isAbsolute(realRootRaw)) {
      throw new FileError("permission_denied", `Path traversal blocked: "${raw}" cannot be verified`, raw);
    }
    const realKey = foldCase(toPosixPathKey(path.normalize(realRaw)));
    const realRootKey = foldCase(toPosixPathKey(path.normalize(realRootRaw)));
    const realRootPrefix = realRootKey.endsWith("/") ? realRootKey : `${realRootKey}/`;
    if (realKey !== realRootKey && !realKey.startsWith(realRootPrefix)) {
      throw new FileError("permission_denied", `Path traversal blocked: "${raw}" resolves outside workspace root`, raw);
    }
  }

  if (resolvedKey === rootKey || resolvedKey.startsWith(`${rootKey}/`)) {
    // Normalize only for the spawn/filter path (`packages/core//src` → `packages/core/src`).
    // Path.normalize preserves leading/trailing spaces in individual segments, and keeps
    // a trailing separator — which makes grep emit `dir//file` and defeats the result
    // filter; strip it except when the value is a filesystem root.
    const normalized = path.normalize(raw);
    if (/^[A-Za-z]:[\\/]$/.test(normalized)) return normalized;
    const trailing = path.getSep() === "\\" ? /\\+$/ : /\/+$/;
    const result = normalized.length > 1 ? normalized.replace(trailing, "") : normalized;

    // The lexical check above cannot see symlinks. Search binaries bypass CoreEnv.fs, so
    // resolve the real path here when the host exposes the capability and require it to
    // remain inside the real workspace root.
    if (coreEnv.fs.realpath) {
      const realPath = path.normalize(await coreEnv.fs.realpath(result));
      const realRoot = path.normalize(await coreEnv.fs.realpath(path.normalize(coreEnv.rootPath)));
      // A pre-capability remote server answers 404 with the lexical path, which may be
      // relative ("."). Only compare when both sides are real absolute paths; the client
      // itself already degrades a missing route to the lexical path.
      if (path.isAbsolute(realPath) && path.isAbsolute(realRoot)) {
        const realPathKey = foldCase(toPosixPathKey(realPath));
        const realRootKey = foldCase(toPosixPathKey(realRoot));
        const rootPrefix = realRootKey.endsWith("/") ? realRootKey : `${realRootKey}/`;
        if (realPathKey !== realRootKey && !realPathKey.startsWith(rootPrefix)) {
          throw new FileError(
            "permission_denied",
            `Path traversal blocked: "${raw}" resolves outside workspace root`,
            raw
          );
        }
      }
    }
    return result;
  }

  throw new FileError("permission_denied", `Path traversal blocked: "${raw}" resolves outside workspace root`, raw);
}

/**
 * Model-facing body for the filesystem search tools: cancel notice, pagination header, rows.
 *
 * `glob` / `grep` / `list_file` render the same envelope, and this text is what the model reads —
 * one definition keeps a cancelled-search notice (and the header wording) from drifting between
 * them. `body` overrides the rows for grep's match/files summary; the row array is still used for
 * the cancelled case.
 */
export function formatSearchModelOutput(input: {
  cancelled?: boolean;
  rows: readonly string[];
  offset: number;
  limit: number;
  body?: string;
}): string {
  if (input.cancelled) {
    return input.rows.length > 0
      ? `[Search cancelled by user — this result is incomplete.]\n${input.rows.join("\n")}`
      : "[Search cancelled by user.]";
  }
  return (
    `offset(current pagination): ${input.offset}; limit(Maximum number of items to return): ${input.limit}\n` +
    (input.body ?? input.rows.join("\n"))
  );
}
