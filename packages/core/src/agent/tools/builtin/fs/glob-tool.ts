import { z } from "zod";

import { defaultPath } from "../../../../env";
import { ExecutionError } from "../../../../env/types.js";
import { isAbortError } from "../../../../runtime-types/abort.js";
import { toPosixPath } from "../../../../utils/posix-path.js";
import { BUILTIN_TOOL_NAMES } from "../../catalog/tool-names.js";
import { defineServerTool, isProjectedModelContent } from "../../runtime/define-tool.js";
import { maybeCacheOutput } from "../../shared/cache/tool-output-cache.js";
import { OUTPUT_LIMITS } from "../../shared/output-limits.js";
import { globOutputSchema } from "../../shared/schemas.js";
import { withDuration } from "../../shared/tool-result.js";
import { canExecArgs, execArgs } from "../shell/exec-args.js";

import { expandBraceGlobs, filterGlobOutput, findPathPattern, normalizeExcludePattern } from "./search/glob-pattern.js";
import {
  formatSearchModelOutput,
  SEARCH_COMMAND_TIMEOUT,
  legacySearchProcessFailure,
  looksLikeMissingBinary,
  quoteForShell,
  resolveSearchPath,
  searchProcessFailure,
} from "./search/search-command.js";
import {
  activeExcludeDirs,
  defaultSearchPolicy,
  isGitWorkTree,
  searchTargetBypassesIgnore,
  type SearchPolicy,
} from "./search/search-policy.js";

import type { CoreEnv } from "../../../../env";
import type { GlobOutput } from "../../shared/schemas.js";

/** Default number of files to return per page */
const DEFAULT_LIMIT = OUTPUT_LIMITS.MAX_ARRAY_ITEMS;

/**
 * Hard cap on brace alternatives for ONE `glob` call.
 *
 * The pattern is model-controlled text (or text a fetched page injected into it) and brace
 * expansion is a cartesian product: `{a..j}{a..j}{a..j}` is 1000 alternatives, and this tool runs
 * with no approval. Each alternative was a separate `fd`/`git`/`find` process, so an innocent
 * looking pattern could exhaust the host's processes and file descriptors before `abortSignal` had
 * anything to abort. 32 covers every real use (`*.{ts,tsx,js}`, `src/{a,b,c}/**`) with room to spare.
 */
const MAX_BRACE_PATTERNS = 32;

/** Peak concurrent searches. `fd`/`git`/`find` are processes, not promises. */
const GLOB_PATTERN_CONCURRENCY = 4;

/** Run at most `limit` searches at a time: the cap above bounds the total, this bounds the peak. */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await run(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Build `fd` arguments.
 *
 * Returned as an array, never a joined string: the pattern and exclude values are passed
 * as discrete argv entries, so a pattern containing spaces, quotes, or shell
 * metacharacters cannot be reinterpreted by a shell — and there is no shell to reinterpret
 * it. The previous version quoted them into a command string, which only worked because
 * bash was always the shell.
 */
function buildFdArgs(
  pattern: string,
  searchPath: string,
  options: {
    type: string;
    exclude: string | undefined;
    absoluteSearchPath?: string;
    excludeDirs: readonly string[];
    noIgnore: boolean;
  }
): string[] {
  const args: string[] = ["--color=never"];

  if (options.type === "directory") {
    args.push("--type", "directory");
  } else if (options.type === "file") {
    args.push("--type", "file");
  }

  // `fd --glob` matches a basename unless `--full-path` is present. A pattern with a
  // directory segment (`packages/*/package.json`, `.agents/**`) would otherwise silently
  // match nothing. Prefix a path pattern with `**/` so it can start at any depth; the
  // JS result filter applies the exact segment semantics afterwards.
  const normalized = pattern.replace(/^\.\//, "");
  const hasPathSegment = normalized.includes("/");
  // Anchor full-path patterns to the search root instead of `**/`. The latter finds a
  // path segment at any depth, so a huge repository can spend the capture budget on
  // irrelevant `dist`/`tmp` trees before the real page. Absolute patterns are accepted by
  // fd's --full-path on every supported version; the JS filter still owns exact semantics.
  const absoluteRoot = options.absoluteSearchPath?.replace(/\/+$/, "");
  const fdPattern =
    hasPathSegment && absoluteRoot
      ? `${absoluteRoot}/${normalized.replace(/^\/+/, "")}`
      : hasPathSegment && !normalized.startsWith("**/")
        ? `**/${normalized}`
        : normalized;
  args.push("--glob", fdPattern);
  // With `--full-path`, `*.json` is matched against `./package.json`, where `*` cannot
  // cross the leading slash and therefore finds nothing. Only switch on full-path mode
  // for path patterns; basename patterns keep fd's native basename matching.
  if (hasPathSegment) {
    args.push("--full-path");
  }
  // Hidden files stay visible (dotfiles are source), but `fd`'s ignore handling — it honours
  // `.gitignore` by default — is dropped only when the caller explicitly targeted a tree the
  // ignore rules would skip. The policy's build/data directories are excluded below either way.
  args.push("--hidden");
  if (options.noIgnore) args.push("--no-ignore");

  for (const dir of options.excludeDirs) {
    args.push("--exclude", dir);
  }

  if (options.exclude && !options.exclude.includes("/") && !options.exclude.includes("**")) {
    // Path-shaped excludes are filtered in JS; fd's --exclude is basename-oriented and
    // disagreed with find for values like `src/*.ts`.
    args.push("--exclude", options.exclude);
  }

  args.push(searchPath);
  return args;
}

/** Both `fd` spellings: `fd` upstream, `fdfind` on Debian/Ubuntu. */
const FD_BINARIES = ["fd", "fdfind"];

/**
 * `find` arguments, as an argv vector.
 */
function buildFindArgs(
  pattern: string,
  searchPath: string,
  options: { type: string; exclude: string | undefined; excludeDirs: readonly string[] }
): string[] {
  const typeFlag = options.type === "directory" ? "d" : options.type === "file" ? "f" : undefined;
  const namePattern = pattern.includes("**") ? pattern.replace(/\*\*\//g, "") : pattern;
  const hasPathSeparator = pattern.includes("/");

  const args: string[] = [searchPath];
  if (typeFlag) args.push("-type", typeFlag);
  if (hasPathSeparator) {
    // `find` prints paths relative to cwd, including the leading `./` when searching `.`.
    // A path pattern without that prefix therefore never matches a relative literal path
    // (`packages/core/src/index.ts`) or `.agents/**`.
    const prefix = searchPath === "." ? "./" : `${searchPath.replace(/\/+$/, "")}/`;
    args.push("-path", `${prefix}${findPathPattern(pattern.replace(/^\.\//, ""))}`);
  } else {
    args.push("-name", namePattern);
  }

  for (const dir of options.excludeDirs) {
    args.push("-not", "-path", `*/${dir}/*`, "-not", "-path", `*/${dir}`);
  }
  if (options.exclude && !options.exclude.includes("/") && !options.exclude.includes("**")) {
    // Simple basename excludes get a command-side pre-filter. Path-shaped excludes are
    // applied by the JS result filter, where fd and find cannot disagree.
    args.push(
      "-not",
      "-path",
      `*/${options.exclude}/*`,
      "-not",
      "-path",
      `*/${options.exclude}`,
      "-not",
      "-name",
      options.exclude
    );
  }

  return args;
}

/**
 * Build `git ls-files` arguments — the ignore-aware rung when `fd` is absent.
 *
 * `find` has no notion of `.gitignore`, so a machine without `fd` listed generated and VCS-excluded
 * trees the repository had already excluded (the grep side had the same gap and read a 524 MB
 * `.agents/` directory). git already knows: `--cached --others --exclude-standard` is "tracked plus
 * untracked, minus ignored", which is exactly the file set a source search means.
 */
function buildGitLsFilesArgs(searchPath: string, options: { excludeDirs: readonly string[] }): string[] {
  const args: string[] = ["-P", "ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", searchPath];
  // Policy directories are not necessarily in `.gitignore`; `git ls-files` has no --exclude-dir,
  // so the equivalent is an exclude pathspec.
  for (const dir of options.excludeDirs) {
    args.push(`:(glob,exclude)**/${dir}/**`);
  }
  return args;
}

/** Directory rows for a file list — git cannot list directories, so they are derived. */
function directoriesOf(fileList: string): string {
  const dirs = new Set<string>();
  for (const file of fileList.split("\n")) {
    const parts = file.split("/");
    for (let depth = 1; depth < parts.length; depth += 1) {
      dirs.add(parts.slice(0, depth).join("/"));
    }
  }
  return [...dirs].join("\n");
}

/**
 * Run the glob search, preferring `fd`, then `git ls-files`, and falling back to `find`.
 *
 * Availability, not failure, drives the fallback: binaries are probed before spawning (and
 * the spawn result re-checked) rather than relying on exit code 127, which is POSIX-only
 * for "command not found" — cmd.exe reports 9009 and PowerShell reports 1, so the
 * code-based check never fired on Windows and a missing `fd` surfaced as an empty result.
 *
 * Truncation to `fetchCount` happens in JS on both paths.
 */
async function runGlobSearch(
  env: CoreEnv,
  pattern: string,
  searchPath: string,
  options: {
    type: string;
    exclude: string | undefined;
    absoluteSearchPath?: string;
    excludeDirs: readonly string[];
    noIgnore: boolean;
    policy: SearchPolicy;
    fetchCount: number;
    signal?: AbortSignal;
  }
): Promise<string> {
  if (canExecArgs(env)) {
    for (const binary of FD_BINARIES) {
      const result = await execArgs(env, binary, buildFdArgs(pattern, searchPath, options), {
        cwd: env.rootPath,
        signal: options.signal,
      });
      if (result.missing) continue;
      const processError = searchProcessFailure(binary, result, options.signal);
      if (processError) throw processError;
      // fd exits 1 for a clean no-match, but a malformed glob also exits non-zero with
      // a diagnostic and no stdout. Treat any such diagnostic-bearing result as "this
      // candidate cannot answer" and let find try the same pattern instead of returning
      // a false empty result.
      if (result.code !== 0 && result.stdout.length === 0 && result.stderr.length > 0) {
        continue;
      }
      return filterGlobOutput(result.stdout, pattern, searchPath, options.fetchCount, env, options.exclude);
    }
    // No `fd`: use the repository's own ignore machinery before falling back to raw `find`.
    if (!options.noIgnore && options.policy.respectVcsIgnore) {
      if (await isGitWorkTree(env, options.signal)) {
        const gitResult = await execArgs(env, "git", buildGitLsFilesArgs(searchPath, options), {
          cwd: env.rootPath,
          signal: options.signal,
        });
        if (!gitResult.missing) {
          const processError = searchProcessFailure("git ls-files", gitResult, options.signal);
          if (processError) throw processError;
          if (gitResult.code !== 0 && gitResult.stdout.length === 0) {
            throw new ExecutionError(
              "unknown",
              `git ls-files failed with exit code ${gitResult.code}: ${gitResult.stderr.trim() || "no diagnostic output"}`
            );
          }
          // `-z` keeps a path containing a newline intact; the filter works line-by-line.
          const fileList = gitResult.stdout.split("\0").filter(Boolean).join("\n");
          const rows = options.type === "directory" ? directoriesOf(fileList) : fileList;
          return filterGlobOutput(rows, pattern, searchPath, options.fetchCount, env, options.exclude);
        }
      }
    }

    const findResult = await execArgs(env, "find", buildFindArgs(pattern, searchPath, options), {
      cwd: env.rootPath,
      signal: options.signal,
    });
    if (findResult.missing) {
      // No search binary is installed. Keep the existing graceful-degrade behaviour;
      // "no candidates" is still a better answer than crashing the tool.
      return "";
    }
    const findProcessError = searchProcessFailure("find", findResult, options.signal);
    if (findProcessError) throw findProcessError;
    // `find` uses 0 even for no matches. A non-zero status with no stdout is a real
    // failure (missing path, unreadable root, bad predicate), not an empty result.
    if (findResult.code !== 0 && findResult.stdout.length === 0) {
      throw new ExecutionError(
        "unknown",
        `find failed with exit code ${findResult.code}: ${findResult.stderr.trim() || "no diagnostic output"}`
      );
    }
    return filterGlobOutput(findResult.stdout, pattern, searchPath, options.fetchCount, env, options.exclude);
  }

  // Legacy path for hosts without argument-vector execution (task 1.7): the same argv,
  // joined and quoted, with truncation still in JS.
  for (const binary of FD_BINARIES) {
    const argv = buildFdArgs(pattern, searchPath, options).map(quoteForShell);
    const result = await env.runCommand(`${binary} ${argv.join(" ")}`, {
      timeout: SEARCH_COMMAND_TIMEOUT,
      cwd: env.rootPath,
      signal: options.signal,
    });
    const missing = looksLikeMissingBinary(result.exitCode, result.stderr);
    const processError = legacySearchProcessFailure(binary, result, options.signal, { missing });
    if (processError) throw processError;
    if (!missing) {
      if (result.exitCode !== 0 && !result.stdout && result.stderr) continue;
      return filterGlobOutput(result.stdout, pattern, searchPath, options.fetchCount, env, options.exclude);
    }
  }
  const findArgv = buildFindArgs(pattern, searchPath, options).map(quoteForShell);
  const findResult = await env.runCommand(`find ${findArgv.join(" ")}`, {
    timeout: SEARCH_COMMAND_TIMEOUT,
    cwd: env.rootPath,
    signal: options.signal,
  });
  const findMissing = looksLikeMissingBinary(findResult.exitCode, findResult.stderr);
  const findProcessError = legacySearchProcessFailure("find", findResult, options.signal, { missing: findMissing });
  if (findProcessError) throw findProcessError;
  if (findMissing) return "";
  if (findResult.exitCode !== 0 && !findResult.stdout) {
    throw new ExecutionError(
      "unknown",
      `find failed with exit code ${findResult.exitCode ?? "unknown"}: ${findResult.stderr.trim() || "no diagnostic output"}`
    );
  }
  return filterGlobOutput(findResult.stdout, pattern, searchPath, options.fetchCount, env, options.exclude);
}

export const createGlobTool = () => {
  return defineServerTool({
    name: BUILTIN_TOOL_NAMES.glob,
    present: { category: "searches" },
    description:
      "Finds paths matching a glob pattern (e.g. '**/*.ts', 'src/**/*.json'). Prefer over tree/list_file when you know a filename pattern; use grep to search file contents. " +
      "Uses `fd` when available, then `git ls-files`, then `find`. " +
      "Respects the repository's ignore rules (.gitignore) and skips common build, dependency and " +
      "agent-runtime directories; hidden files are still listed. Pass `path` to list inside an " +
      "ignored directory — an explicit path overrides the ignore rules for that subtree. " +
      "Supports pagination, type filtering (file/directory), and automatic exclusion of common non-source directories.",
    inputSchema: z.object({
      pattern: z
        .string()
        .describe("Glob pattern, relative to `path` (e.g. '**/*.js', 'src/**/*.ts'); use `**/` prefix for any depth."),
      path: z.string().optional().describe("Search directory, relative to project root (default: current)."),
      type: z
        .enum(["file", "directory", "all"])
        .optional()
        .describe("Type of entries to find: 'file' (default), 'directory', or 'all' for both."),
      offset: z
        .number()
        .int({ message: "offset: must be an integer" })
        .min(0, { message: "offset: must be >= 0 (0-indexed)" })
        .optional()
        .describe("Number of files to skip (0-indexed). Use for pagination. Defaults to 0."),
      limit: z
        .number()
        .int({ message: "limit: must be an integer" })
        .min(1, { message: "limit: must be >= 1" })
        .max(DEFAULT_LIMIT, { message: "limit: exceeds maximum" })
        .optional()
        .describe(`Maximum number of files to return. Defaults to ${DEFAULT_LIMIT}.`),
      exclude: z
        .string()
        .optional()
        .describe("Additional directory or file pattern to exclude (e.g., 'vendor', '*.log')."),
    }),
    outputSchema: globOutputSchema,
    execute: async ({ pattern, path, type, offset, limit, exclude }, { toolCallId, abortSignal, coreEnv }) => {
      return withDuration(async () => {
        const searchPath = await resolveSearchPath(coreEnv, path);
        const skip = offset ?? 0;
        const take = limit ?? DEFAULT_LIMIT;
        // A trailing slash is the conventional directory spelling (`src/`, `src/**/`).
        // Strip it before matching and treat it as a directory query; otherwise the
        // command-side pattern literally required a path ending in `/`, which no result has.
        const directoryPattern = pattern.length > 1 && pattern.endsWith("/");
        const effectivePattern = directoryPattern ? pattern.replace(/\/+$/, "") : pattern;
        const fileType = directoryPattern ? "directory" : (type ?? "file");
        const fetchCount = skip + take + 1;
        const normalizedExclude = exclude ? normalizeExcludePattern(exclude) : undefined;
        const absoluteSearchPath = toPosixPath((coreEnv.path ?? defaultPath).resolve(coreEnv.rootPath, searchPath));

        // The same policy `grep` uses: build/dependency/data trees are never source, and the
        // repository's ignore rules apply unless the caller named a tree they would skip.
        const policy = defaultSearchPolicy();
        const searchOptions = {
          type: fileType,
          exclude: normalizedExclude,
          absoluteSearchPath,
          excludeDirs: activeExcludeDirs(searchPath, policy, coreEnv.rootPath),
          noIgnore: await searchTargetBypassesIgnore(coreEnv, policy, searchPath, {
            isFile: false,
            signal: abortSignal,
          }),
          policy,
          fetchCount,
          signal: abortSignal,
        };

        // Same contract as grep's: a run abort is a cancel, never "no files found" — see the note
        // there. `resolveSearchPath` reads the path only, so the search is the only stoppable step.
        let rawOutput: string;
        try {
          // Expand with a HARD cap one above our own: the check must happen while the product is
          // built, not after it (a 6-group pattern is 64M strings before any length test runs).
          const expansion = expandBraceGlobs(effectivePattern, MAX_BRACE_PATTERNS + 1);
          if (expansion.overflowed || expansion.patterns.length > MAX_BRACE_PATTERNS) {
            // Reject before spawning anything: the failure the cap exists to prevent is the
            // fan-out itself, so running "the first 32" would still be work the caller did not ask
            // for and would silently return a partial answer.
            return {
              files: [] as string[],
              content: `Pattern expands to more than ${MAX_BRACE_PATTERNS} brace alternatives (the limit). Narrow the brace groups or run separate glob calls.`,
              offset: skip,
              limit: take,
              cachedOutputPath: null,
            };
          }
          const patterns = expansion.patterns;
          const parts = await mapWithConcurrency(patterns, GLOB_PATTERN_CONCURRENCY, (candidate) =>
            runGlobSearch(coreEnv, candidate, searchPath, searchOptions)
          );
          rawOutput = [...new Set(parts.flatMap((part) => part.split("\n").filter(Boolean)))].join("\n");
        } catch (err) {
          if (!isAbortError(err, abortSignal)) throw err;
          return {
            files: [] as string[],
            content: "",
            offset: skip,
            limit: take,
            cancelled: true,
          };
        }

        const allFiles = rawOutput
          .split("\n")
          .map((line) => line.replace(/\r$/, ""))
          .filter((line) => line.length > 0);

        // Fewer than the fetch cap means nothing was cut: the union is the true total. (A capped
        // pattern alone contributes `fetchCount` lines, so the deduped union cannot fall below it.)
        const totalKnown = allFiles.length < fetchCount ? allFiles.length : undefined;

        if (allFiles.length === 0) {
          return {
            files: [] as string[],
            content: "",
            offset: skip,
            limit: take,
            ...(totalKnown !== undefined ? { totalKnown } : {}),
            cachedOutputPath: null,
          };
        }

        const paginatedFiles = allFiles.slice(skip, skip + take);

        const fullOutputText = paginatedFiles.join("\n");
        const cached = await maybeCacheOutput(coreEnv, fullOutputText, `${toolCallId}-glob`, { pageOnly: true });
        const { cachedOutputPath } = cached;

        // files always carries the requested page (structured metadata for the UI
        // and external_* consumers) — `content` holds the model preview (cached
        // head/tail for large results) and `cachedOutputPath` the full list on disk.
        return {
          files: paginatedFiles,
          content: cached.content,
          offset: skip,
          limit: take,
          ...(totalKnown !== undefined ? { totalKnown } : {}),
          cachedOutputPath,
        };
      });
    },
    // Only send the file list to the LLM — pattern/path are echoed in the
    // input, pagination/truncation/cache metadata is for the UI only.
    toModelOutput({ output }: { toolCallId: string; input: unknown; output: GlobOutput }) {
      if (isProjectedModelContent(output)) return output;
      const rows = output.files ?? [];
      return [
        {
          type: "text" as const,
          content: formatSearchModelOutput({
            cancelled: output.cancelled,
            rows,
            offset: output.offset,
            limit: output.limit,
            body: output.content || rows.join("\n"),
          }),
        },
      ];
    },
  });
};
