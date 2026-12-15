/**
 * Command analyzer — build a structured safety report for a shell command.
 *
 * Pure functions + injected context (root/cwd/home/env/path). All runtime
 * access flows through the injected {@link CommandAnalysisContext}, which is
 * constructed from CoreEnv by {@link createAnalysisContext} — no direct
 * `process`/`os`/global access (runtime-agnostic).
 *
 * Ported from opencode (`tmp/sst-opencode/.../tool/shell.ts`): file-command
 * sets, path-arg expansion (`~`, `$VAR`, `$HOME`/`$PWD`), glob truncation,
 * and `containsPath` for project-internal/external classification. PowerShell
 * cmdlets and win32 path handling from opencode are intentionally trimmed
 * (bash-first).
 */

import { toPosixPathKey } from "../../../../../utils/posix-path.js";

import { canonicalizeCommandName, commandName, commandPrefix } from "./command-arity.js";
import { extractCommands, extractTreeEnvAssignmentKeys, parseCommandTree, resolveShellKind } from "./command-parser.js";
import { hasCommandSubstitution, tokenizeCommandString } from "./command-tokenizer.js";
import { inlineEnvAssignmentKeys } from "./env-override-safety.js";
import { PATH_INSPECTION_COMMANDS, PATH_OPERAND_COMMANDS, pathArgs } from "./path-args.js";
import { isReadOnlyInvocation } from "./readonly-rules.js";
import {
  BENIGN_REDIRECTION,
  hasWriteRedirection,
  hasWriteRedirectionAcrossCommands,
  readRedirectionTargets,
  unquote,
} from "./redirection.js";

import type { ParsedCommand, ShellKind } from "./command-parser.js";
import type { ResolvedCoreEnv, CoreEnvPath } from "../../../../../env";

// ============================================================================
// Types
// ============================================================================

export interface CommandAnalysisContext {
  /** Workspace root path (CoreEnv.rootPath). */
  rootPath: string;
  /** Working directory for relative path resolution. */
  cwd: string;
  /** Home directory (CoreEnv.homedir()) for `~` expansion. */
  home?: string;
  /** Environment variables (CoreEnv.getEnv()) for `$VAR` expansion. */
  env?: Record<string, string | undefined>;
  /** Path utilities (CoreEnvPath — POSIX via pathe by default). */
  path: CoreEnvPath;
  /** Owning runtime environment; command parsing/grammar lookup is scoped to it. */
  coreEnv?: ResolvedCoreEnv;
  /**
   * Shell the command will run under. Resolved from the host when omitted; callers that
   * already know it should pass it so the grammar choice and the execution agree.
   */
  shellKind?: ShellKind;
}

export interface FileOpAnalysis {
  /** Command name performing the file operation. */
  op: string;
  /** Original argument as written. */
  arg: string;
  /** Resolved absolute path (empty when unresolvable). */
  resolvedPath: string;
  /** True when the resolved path is outside the project root. */
  external: boolean;
  /** True when the argument could not be statically resolved (variables/globs). */
  unresolvable?: boolean;
}

export interface CommandAnalysis {
  /** Raw argument tokens (command name first). */
  tokens: string[];
  /** Command source text. */
  source: string;
  /** Normalized command + subcommand prefix tokens. */
  prefix: string[];
  /** Normalized prefix joined (e.g. `"git status"`). */
  normalized: string;
  /** True when the command is read-only and safe to auto-approve. */
  isReadOnly: boolean;
  /** File operations detected on this command. */
  fileOps: FileOpAnalysis[];
}

export interface CommandSafetyReport {
  /** False when the command was not parsed from an AST (grammar unavailable or parse failed). */
  ok: boolean;
  /**
   * True when the target shell has no bundled grammar, so the report was built from the
   * table-driven fallback rather than an AST. Distinct from `ok: false` with `parsed: true`,
   * which means a grammar existed but the command did not parse.
   */
  grammarUnavailable?: boolean;
  commands: CommandAnalysis[];
  /** True when any file path resolves outside the project root. */
  anyExternalDir: boolean;
  /** True when any command writes the filesystem (write ops / write redirects). */
  anyWriteOp: boolean;
  /** Env keys assigned inline as command prefixes, e.g. `PATH=/tmp/evil ls`. */
  inlineEnvOverrides?: string[];
}

// ============================================================================
// File-command sets (opencode shell.ts FILES / CMD_FILES, bash-focused)
// ============================================================================

const CWD_COMMANDS = new Set(["cd", "chdir"]);
const READ_FILE_COMMANDS = new Set([
  "cat",
  "head",
  "tail",
  "grep",
  "find",
  "sed",
  "wc",
  "sort",
  "ls",
  // Windows-native read-only file commands
  "dir",
  "type",
  "more",
  "findstr",
]);
/** Commands that mutate the filesystem (path args are treated as write targets). */
const WRITE_OPS = new Set([
  "rm",
  "cp",
  "mv",
  "mkdir",
  "touch",
  "chmod",
  "chown",
  // cmd.exe variants (kept for parity with opencode; not primary on bash hosts)
  "copy",
  "del",
  "erase",
  "md",
  "move",
  "rd",
  "ren",
  "rename",
  "rmdir",
]);

/** All commands whose arguments are file paths (path-external analysis applies). */
const FILE_COMMANDS = new Set([...CWD_COMMANDS, ...READ_FILE_COMMANDS, ...WRITE_OPS]);

/** Every command for which the path axis runs — one set, so a new subset cannot be forgotten. */
const PATH_BEARING_COMMANDS = new Set([...FILE_COMMANDS, ...PATH_OPERAND_COMMANDS, ...PATH_INSPECTION_COMMANDS]);

// ============================================================================
// Path argument expansion (opencode unquote/home/envValue/expand/prefix)
// ============================================================================

function homeExpand(text: string, ctx: CommandAnalysisContext): string {
  if (!ctx.home) return text;
  if (text === "~") return ctx.home;
  if (text.startsWith("~/") || text.startsWith("~\\")) return ctx.path.join(ctx.home, text.slice(2));
  return text;
}

function envExpand(text: string, ctx: CommandAnalysisContext): string {
  return text
    .replace(/\$\{env:([^}]+)\}/gi, (_, key: string) => ctx.env?.[key] ?? "")
    .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (_, key: string) => ctx.env?.[key] ?? "")
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, key: string) => {
      if (key === "HOME") return ctx.home ?? "";
      if (key === "PWD") return ctx.cwd;
      return ctx.env?.[key] ?? "";
    });
}

/** Expand a raw argument into a concrete string (unquote → env → home). */
function expandArg(text: string, ctx: CommandAnalysisContext): string {
  return homeExpand(envExpand(unquote(text), ctx), ctx);
}

/** True when the argument cannot be statically resolved to a concrete path. */
function isDynamicArg(text: string): boolean {
  if (text.startsWith("(") || text.startsWith("@(")) return true;
  return text.includes("$(") || text.includes("${") || text.includes("`") || text.includes("$");
}

/** Truncate a path at the first glob metacharacter (`?`, `*`, `[`). */
function globPrefix(text: string): string | undefined {
  const match = /[?*[]/.exec(text);
  if (!match) return text;
  if (match.index === 0) return undefined;
  return text.slice(0, match.index);
}

/**
 * Whether `child` resolves inside `parent`.
 *
 * Both sides are compared in a canonical forward-slash form. That is deliberate: the host's
 * `path.normalize` and its separator can disagree — `pathe` normalizes `C:\repo` to `C:/repo`
 * while reporting `\` as its separator — so building a prefix from a normalized path and a
 * separator of a different flavour produced a false "outside the root" verdict for Windows
 * paths. Comparing in one canonical form is immune to which flavour produced the values, and
 * it is the shared path rule rather than a convention re-stated here.
 *
 * The host's own `normalize` is still used, so a Windows env resolves `C:\a\..\b` correctly;
 * only the separator used for the comparison is fixed.
 */
function containsPath(parent: string, child: string, path: CoreEnvPath): boolean {
  const canonical = (p: string) => toPosixPathKey(path.normalize(p));
  const normalizedParent = canonical(parent);
  const normalizedChild = canonical(child);
  if (normalizedChild === normalizedParent) return true;
  return normalizedChild.startsWith(`${normalizedParent}/`);
}

/**
 * Filters that are read-only *unless* given a flag that writes.
 *
 * These names are otherwise pure stdin→stdout transforms, which is why they appear all over
 * read-only inspection pipelines (`grep … | sed -n '1,20p' | head`). Their whole-command
 * read-only status is therefore conditional: `sed -i` edits in place, `sort -o` writes a file,
 * `sort --compress-program` executes a program, and `awk` can shell out. A name-only allowlist
 * would have granted write/execute access to all of them, so the flag is part of the
 * classification.
 */
const MUTATING_FILTER_FLAGS: Record<string, (token: string) => boolean> = {
  sed: (token) => token === "-i" || token.startsWith("-i") || token === "--in-place" || token.startsWith("--in-place"),
  // `sort -o file` writes a file; `--compress-program=CMD` RUNS CMD over its temporary files
  // (`sort -S 1M --compress-program=./evil big.txt` executes `evil`), which made sort an
  // executor reachable through a name that the read-only table admitted without a prompt.
  sort: (token) =>
    token === "-o" ||
    token.startsWith("-o") ||
    token === "--output" ||
    token.startsWith("--output") ||
    token === "--compress-program" ||
    token.startsWith("--compress-program="),
  // `awk` may run arbitrary commands from its program: `awk 'BEGIN{system("rm -rf x")}'`.
  // `print > "file"` is caught separately by the write-redirection scan.
  awk: (token) => /system\s*\(/.test(token),
};

/**
 * `find` predicates that write or execute.
 *
 * `find` is a read-only traversal on its own (`find . -name "*.ts"`), so its *predicate* — not
 * its name — decides. `-delete` removes matches; `-exec` / `-execdir` / `-ok` / `-okdir` run an
 * arbitrary command per match; `-fprint` / `-fprint0` / `-fprintf` / `-fls` write their listing
 * to a file. Any one of them makes the whole invocation a write, so a name-only read-only entry
 * would have auto-approved `find . -delete` and `find . -exec rm -rf {} ;`.
 */
const FIND_WRITE_PREDICATES = new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);

/** Index of the `delim` closing the field starting at `start`, honouring escapes; `-1` if absent. */
function skipDelimited(script: string, start: number, delim: string): number {
  let i = start;
  while (i < script.length) {
    if (script[i] === "\\") {
      i += 2;
      continue;
    }
    if (script[i] === delim) return i;
    i += 1;
  }
  return -1;
}

/**
 * Index just past a single sed address at `i` (`$`, `N`, `N~M`, `/re/`, `\crec`, `+N`), or `i`
 * unchanged when no address starts here.
 */
function skipSedAddress(script: string, i: number): number {
  const c = script[i];
  if (c === "$") return i + 1;
  if (c === "+") {
    let j = i + 1;
    while (j < script.length && script[j] >= "0" && script[j] <= "9") j += 1;
    return j;
  }
  if (c >= "0" && c <= "9") {
    let j = i;
    while (j < script.length && script[j] >= "0" && script[j] <= "9") j += 1;
    if (script[j] === "~") {
      j += 1;
      while (j < script.length && script[j] >= "0" && script[j] <= "9") j += 1;
    }
    return j;
  }
  if (c === "/") {
    const end = skipDelimited(script, i + 1, "/");
    return end < 0 ? script.length : end + 1;
  }
  if (c === "\\") {
    if (i + 1 >= script.length) return script.length;
    const end = skipDelimited(script, i + 2, script[i + 1]);
    return end < 0 ? script.length : end + 1;
  }
  return i;
}

/** Skip an optional `addr` / `addr1,addr2` prefix, returning the index of the command character. */
function skipSedAddresses(script: string, i: number): number {
  let j = skipSedAddress(script, i);
  if (j === i) return i;
  while (j < script.length && /\s/.test(script[j])) j += 1;
  if (script[j] === ",") {
    j += 1;
    while (j < script.length && /\s/.test(script[j])) j += 1;
    const after = skipSedAddress(script, j);
    if (after > j) j = after;
  }
  return j;
}

/**
 * Whether a sed script writes or executes.
 *
 * A bare scan for the letters `w` / `e` would flag `s/world/earth/`, because those letters sit
 * inside the pattern and replacement. Sed commands are addressed (`1,20p`, `/foo/w file`) and the
 * `s` / `y` commands carry a delimited pattern/replacement, so this walks each command instead:
 * skip the address prefix, read the command character, and for `s` / `y` skip both delimited
 * fields before reading flags. `w` / `W` (write to a file), `r` / `R` (read a file into the
 * stream) and `e` (execute a command) are mutating wherever they appear — as the command itself
 * or as an `s` flag. A malformed delimited command is treated as mutating (conservative).
 */
function sedScriptMutates(script: string): boolean {
  let i = 0;
  const n = script.length;
  while (i < n) {
    while (i < n && /[\s;]/.test(script[i])) i += 1;
    if (i >= n) break;
    i = skipSedAddresses(script, i);
    while (i < n && /\s/.test(script[i])) i += 1;
    if (i >= n) break;
    const cmd = script[i];
    if (cmd === "w" || cmd === "W" || cmd === "r" || cmd === "R" || cmd === "e") return true;
    if (cmd === "s" || cmd === "y") {
      if (i + 1 >= n) return true; // malformed — conservative
      const delim = script[i + 1];
      const patternEnd = skipDelimited(script, i + 2, delim);
      if (patternEnd < 0) return true;
      const replacementEnd = skipDelimited(script, patternEnd + 1, delim);
      if (replacementEnd < 0) return true;
      if (cmd === "s") {
        // Trailing flags: only `w` / `W` / `e` write or execute.
        let j = replacementEnd + 1;
        while (j < n && !/[\s;]/.test(script[j])) {
          const flag = script[j];
          if (flag === "w" || flag === "W" || flag === "e") return true;
          j += 1;
        }
        i = j;
        continue;
      }
      i = replacementEnd + 1;
      continue;
    }
    i += 1;
  }
  return false;
}

/**
 * The script argument(s) of a `sed` command's tokens.
 *
 * Sed takes its script either from `-e` / `--expression` (repeatable) or, when neither is present,
 * from the first non-flag argument (`sed 's/a/b/' file`). Both spellings must be inspected.
 */
function sedScriptArgs(tokens: string[]): string[] {
  const args = tokens.slice(1);
  const explicit: string[] = [];
  let hasExpression = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "-e" || arg === "--expression") {
      hasExpression = true;
      if (i + 1 < args.length) explicit.push(args[i + 1]);
      i += 1;
    } else if (arg.startsWith("--expression=")) {
      hasExpression = true;
      explicit.push(arg.slice("--expression=".length));
    } else if (arg.startsWith("-e") && arg.length > 2) {
      hasExpression = true;
      explicit.push(arg.slice(2));
    }
  }
  if (hasExpression) return explicit;
  const script = args.find((arg) => !arg.startsWith("-"));
  return script === undefined ? [] : [script];
}

/** True when a would-be read-only filter carries a flag or script that makes it write. */
function usesMutatingFilterFlag(name: string, tokens: string[]): boolean {
  const probe = MUTATING_FILTER_FLAGS[name];
  if (!probe) return false;
  if (tokens.slice(1).some(probe)) return true;
  // `sed` additionally mutates when its *script* contains a write/exec command — a whole class
  // the flag probe above cannot see, since `sed 'w /tmp/pwn' f` carries no flag at all.
  return name === "sed" && sedScriptArgs(tokens).some(sedScriptMutates);
}

/**
 * Whether a single command is read-only, given it already carries no write op, no write
 * redirection, and no background marker.
 *
 * Cases, all conservative:
 *
 * - `cd` — read-only by nature: it changes only the shell's working directory, and it is the
 *   one command whose path argument must be checked here instead of via the generic file-arg
 *   scan. That check is what keeps `cd /etc` (an *absolute* path outside the project) asking;
 *   a bare `cd` or an in-root relative one is not a write by any reading.
 * - `env` — read-only only as a pure assignment list (`env FOO=1`); any option or trailing
 *   command (`env -i sh -c …`, `env rm -rf x`) makes it a launcher for another program.
 * - `find` — read-only unless a write/exec predicate (`-delete`, `-exec`, `-fprint`, …) is
 *   present; the predicate, not the command name, is what mutates.
 * - `git … --output…` — `git diff` / `log` / `show` are otherwise read-only but `--output[=]`
 *   writes a file, so it is excluded (the `--output-indicator-*` options are not writes).
 * - {@link MUTATING_FILTER_FLAGS} names — read-only *unless* the write flag/script is present.
 * - {@link READONLY_PREFIXES} — the command is read-only by name (`cat`, `ls`, `git status`).
 *
 * The `cd` case exists because it is in every chained inspection command (`cd repo && grep …`)
 * but in neither READONLY_PREFIXES nor — as a path argument — `FILE_COMMANDS`, so an entire
 * read-only exploration chain was blocked by its first segment.
 */
function classifyReadOnly(
  name: string,
  prefix: string[],
  normalized: string,
  tokens: string[],
  ctx: CommandAnalysisContext
): boolean {
  if (name === "cd") {
    const target = pathArgs(tokens)[0];
    if (target === undefined) return true;
    const expanded = expandArg(target, ctx);
    const globbed = globPrefix(expanded);
    if (isDynamicArg(target) || expanded.includes("$") || expanded === "" || globbed === undefined) return false;
    const resolved = ctx.path.isAbsolute(globbed) ? ctx.path.normalize(globbed) : ctx.path.resolve(ctx.cwd, globbed);
    return containsPath(ctx.rootPath, resolved, ctx.path);
  }

  if (name === "env") {
    // `env` is read-only only as a pure assignment list: `env`, `env FOO=1`, `env A=1 B=2`.
    // Any option or command word (`env -i sh -c …`, `env rm -rf x`, `env -u FOO cmd`) turns it
    // into a launcher for another program — that program, not `env`, decides what runs.
    return tokens.slice(1).every((token) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(token));
  }

  if (name === "find") {
    return !tokens.slice(1).some((token) => FIND_WRITE_PREDICATES.has(token));
  }

  // `git diff` / `log` / `show` can write a file directly with `--output` / `--output=…`, which
  // their read-only prefixes would otherwise wave through. `--output-indicator-*` is a display
  // option, not a write, so only the exact/`=` forms count.
  if (normalized.startsWith("git ")) {
    const writesOutput = tokens.slice(1).some((token) => token === "--output" || token.startsWith("--output="));
    if (writesOutput) return false;
  }

  if (normalized in MUTATING_FILTER_FLAGS) return !usesMutatingFilterFlag(normalized, tokens);

  // `node -v` style prefixes are the only multi-token entries; keep the original lookup for them.
  return isReadOnlyInvocation(normalized, prefix, tokens);
}

/**
 * Background marker (` & ` / trailing `&`), excluding `&&`.
 *
 * A `&` that is part of a redirection is not a background marker: `2>&1` duplicated a
 * descriptor, it did not put the command in the background. Reading it as one was the reason
 * `cmd 2>&1` — shell noise every inspection command carries — was classified as a background
 * write and promoted the *other* commands in the same line to non-read-only as well.
 */
function isBackgroundCommand(command: string, source: string): boolean {
  const stripped = command.replace(BENIGN_REDIRECTION, " ");
  if (/(^|[^&])&([^&]|$)/.test(stripped)) return true;
  return /&\s*$/.test(source.replace(BENIGN_REDIRECTION, " "));
}

// ============================================================================
// Analysis
// ============================================================================

/**
 * Build a safety report for a shell command.
 *
 * Two paths, selected by the shell the command will actually run under:
 *
 * - **Grammar available** (bash): parse an AST and classify each command from it, as before.
 * - **Grammar unavailable** (PowerShell, cmd.exe, unknown): tokenize and classify from the
 *   built-in tables. This exists because a parse failure used to return `commands: []`, which
 *   meant no command could ever be recognised as read-only and evaluators always fell through
 *   to "requires approval" — and subagents downgrade that to a denial. The visible effect was
 *   that a subagent could not run *any* command on Windows, with a message implying a user
 *   prompt would unblock it.
 *
 * FAIL-SAFE INVARIANT (the security-relevant part): the fallback may only ever grant read-only
 * status for a command whose normalized prefix is in {@link READONLY_PREFIXES} and which is
 * not a write op, carries no write redirection, and whose path arguments stay inside the
 * project root. It must never grant write or external-dir status, and anything it cannot
 * confidently classify stays as it was — unrecognised commands are simply not read-only, so
 * they keep the conservative outcome.
 */
export async function analyzeCommand(command: string, ctx: CommandAnalysisContext): Promise<CommandSafetyReport> {
  const shellKind = ctx.shellKind ?? (await resolveShellKind(ctx.coreEnv));

  // `unknown` means the host did not report a shell. Try the grammar anyway — plenty of hosts
  // are bash and simply do not advertise it — but only trust a *productive* parse. If the
  // bash grammar finds nothing, the command is more likely some other shell's syntax, so fall
  // through to the tables rather than reporting an empty (and therefore always-ask) report.
  if (shellKind === "bash" || shellKind === "unknown") {
    const tree = ctx.coreEnv ? await parseCommandTree(command, ctx.coreEnv) : null;
    if (tree) {
      const parsed = extractCommands(tree);
      // A command substitution is itself a command that runs, and the substitution body is
      // what carries the risk (`echo "$(rm -rf x)"`). The bash grammar does surface it, so
      // requiring the parse to have found it is a cheap consistency check: if it did not — a
      // grammar that is older or narrower than the syntax in use — the parse is not
      // trustworthy for this string, and the token table view is the conservative answer even
      // for a reported `bash`.
      const substitutionsCovered = !hasCommandSubstitution(command) || parsed.length > 1;
      if ((parsed.length > 0 || shellKind === "bash") && substitutionsCovered) {
        return await analyzeParsedCommands(parsed, command, ctx, {
          inlineEnvOverrides: extractTreeEnvAssignmentKeys(tree),
        });
      }
    } else if (shellKind === "bash") {
      // A grammar exists for this shell but the command did not parse. There is no token view
      // more trustworthy than the parser's own failure, so stay conservative — and still expose
      // inline env keys so the env-override HARD policy survives in auto mode.
      return {
        ok: false,
        commands: [],
        anyExternalDir: true,
        anyWriteOp: true,
        inlineEnvOverrides: inlineEnvAssignmentKeys(command),
      };
    }
  }

  // No grammar for this shell (PowerShell, cmd.exe, or an unproductive unknown): classify from
  // the tables, and say so in the report.
  const tokens = tokenizeCommandString(command);
  const fallbackCommands: ParsedCommand[] = tokens.map((parts) => ({ tokens: parts, source: parts.join(" ") }));
  const fallbackReport = await analyzeParsedCommands(fallbackCommands, command, ctx, {
    // The tokenizer strips redirections, so `cmd.source` no longer carries them. Detect them
    // on the original string instead — but per segment, so a `>` that belongs to a different
    // command (or to PowerShell syntax) is not attributed to a read-only one.
    globalWriteRedirection: hasWriteRedirectionAcrossCommands(command),
    globalBackground: isBackgroundCommand(command, command),
  });
  return { ...fallbackReport, ok: false, grammarUnavailable: true };
}

/**
 * Resolve a symlink chain before containment is judged, when the host can.
 *
 * The lexical check cannot see that `./leak -> /etc/shadow`; the search tools already take this
 * step for exactly that reason (`search-command.ts`), and the shell path axis was the one place
 * still judging the *name*.
 *
 * `escaped` is the important half. The node server's `fs.realpath` runs its OWN containment gate
 * and throws `permission_denied` when the REAL target is outside the root — treating that error as
 * "cannot resolve, keep the lexical answer" would hand back exactly the in-root name that hides the
 * escape. Only a missing target (a write target) is benign; everything else is fail-closed.
 */
interface RealPathVerdict {
  path: string;
  /** The host refused the path because its real target leaves the workspace — never trust it. */
  escaped: boolean;
}

async function realPathOf(ctx: CommandAnalysisContext, candidate: string): Promise<RealPathVerdict> {
  const fs = ctx.coreEnv?.fs;
  if (!fs?.realpath) return { path: candidate, escaped: false };
  try {
    // Call through `fs`: a host may implement `realpath` as a method, and a destructured reference
    // would lose its `this` (throwing a TypeError, which the catch would then read as an escape).
    return { path: ctx.path.normalize(await fs.realpath(candidate)), escaped: false };
  } catch (error) {
    const code = (error as { code?: unknown } | null | undefined)?.code;
    // A path that does not exist yet cannot contain a link to follow (and a write target is
    // legitimately absent). Every other failure is treated as an escape.
    if (code === "not_found" || code === "ENOENT") return { path: candidate, escaped: false };
    return { path: candidate, escaped: true };
  }
}

type ResolvedCandidate =
  | { unresolvable: true; rawArg: string }
  | { unresolvable: false; rawArg: string; resolvedPath: string; external: boolean };

/**
 * Classify a list of parsed commands.
 *
 * Shared by the AST path and the fallback so both apply the identical read-only rule — a
 * second implementation is what would let the fallback drift permissive.
 *
 * `overrides` exists only for the fallback, whose input has had redirections tokenized away.
 */
async function analyzeParsedCommands(
  parsed: ParsedCommand[],
  originalCommand: string,
  ctx: CommandAnalysisContext,
  overrides: {
    globalWriteRedirection?: boolean;
    globalBackground?: boolean;
    inlineEnvOverrides?: readonly string[];
  } = {}
): Promise<CommandSafetyReport> {
  const commands: CommandAnalysis[] = [];
  let anyExternalDir = false;
  let anyWriteOp = false;
  // Root once per report: a project root reached through a symlink must compare in the same
  // namespace as the resolved operands, or every in-root path reads as external.
  //
  // The working directory is a path the command reads THROUGH, and the operand scan cannot see it:
  // `ls` / `find` with no operands read `cwd`, and every relative operand resolves against it. So
  // `run_command({ command: "ls", cwd: "/etc" })` was classified read-only and auto-approved while
  // the same read spelled as an operand (`ls /etc`) asked. Judged on the REAL path, like operands —
  // a workspace-internal cwd that is a symlink out must not pass either. Probed in parallel so a
  // remote CoreEnv pays one round-trip, and skipped entirely for the default (cwd === rootPath).
  const cwdIsRoot = ctx.path.normalize(ctx.cwd) === ctx.path.normalize(ctx.rootPath);
  const [realRootProbe, realCwdProbe] = await Promise.all([
    realPathOf(ctx, ctx.rootPath),
    cwdIsRoot ? Promise.resolve(undefined) : realPathOf(ctx, ctx.cwd),
  ]);
  const realRoot = realRootProbe.path;
  if (realCwdProbe && (realCwdProbe.escaped || !containsPath(realRoot, realCwdProbe.path, ctx.path))) {
    anyExternalDir = true;
  }

  for (const cmd of parsed) {
    const name = canonicalizeCommandName(commandName(cmd.tokens));
    const prefix = commandPrefix(cmd.tokens);
    const normalized = prefix.join(" ");
    const isWriteCmd = WRITE_OPS.has(name);
    const writeRedirection = overrides.globalWriteRedirection ?? hasWriteRedirection(cmd.source);
    const background = overrides.globalBackground ?? isBackgroundCommand(originalCommand, cmd.source);
    const harmless = !isWriteCmd && !writeRedirection && !background;
    const isReadOnly = harmless && classifyReadOnly(name, prefix, normalized, cmd.tokens, ctx);

    const fileOps: FileOpAnalysis[] = [];
    if (PATH_BEARING_COMMANDS.has(name)) {
      // Token operands plus every `<` object in the WHOLE command string. A redirection can attach
      // to a compound/subshell (`{ cat; } < /etc/shadow`), where it belongs to no single command
      // node, and the fallback tokenizer strips it from `cmd.source` as well. Charging a sibling
      // command with it can only ask more often, never less.
      const candidates = Array.from(new Set([...pathArgs(cmd.tokens), ...readRedirectionTargets(originalCommand)]));
      // Resolved in parallel: on a remote CoreEnv each `realpath` is an HTTP round-trip, and a
      // command with N operands used to wait for N sequential RPCs on the approval path.
      const resolved: ResolvedCandidate[] = await Promise.all(
        candidates.map(async (rawArg): Promise<ResolvedCandidate> => {
          const expanded = expandArg(rawArg, ctx);
          const globbed = globPrefix(expanded);
          if (isDynamicArg(rawArg) || expanded.includes("$") || expanded === "" || globbed === undefined) {
            // Unresolvable path (variables/globs) — conservative: treat as external.
            return { unresolvable: true, rawArg };
          }
          const resolvedPath = ctx.path.isAbsolute(globbed)
            ? ctx.path.normalize(globbed)
            : ctx.path.resolve(ctx.cwd, globbed);
          // Judge the REAL target, not the name: an absolute symlink committed in the repo
          // (`leak -> /etc/shadow`) is lexical-inside and would otherwise auto-approve its read.
          const real = await realPathOf(ctx, resolvedPath);
          return {
            unresolvable: false,
            rawArg,
            resolvedPath,
            external: real.escaped || !containsPath(realRoot, real.path, ctx.path),
          };
        })
      );
      for (const op of resolved) {
        if (op.unresolvable) {
          fileOps.push({ op: name, arg: op.rawArg, resolvedPath: "", external: true, unresolvable: true });
          anyExternalDir = true;
          continue;
        }
        fileOps.push({ op: name, arg: op.rawArg, resolvedPath: op.resolvedPath, external: op.external });
        if (op.external) anyExternalDir = true;
      }
    }

    if (isWriteCmd || writeRedirection) anyWriteOp = true;
    commands.push({ tokens: cmd.tokens, source: cmd.source, prefix, normalized, isReadOnly, fileOps });
  }

  return {
    ok: true,
    commands,
    anyExternalDir,
    anyWriteOp,
    inlineEnvOverrides: [
      ...new Set([...(overrides.inlineEnvOverrides ?? []), ...inlineEnvAssignmentKeys(originalCommand)]),
    ],
  };
}

/**
 * Build an analysis context from CoreEnv (runtime-agnostic).
 * `overrides` allow callers to pin cwd/home/env for testing or specific runs.
 */
export async function createAnalysisContext(
  env: ResolvedCoreEnv,
  overrides?: Partial<CommandAnalysisContext>
): Promise<CommandAnalysisContext> {
  const [home, envVars] = await Promise.all([env.homedir(), env.getEnv()]);
  const path = overrides?.path ?? env.path;
  const rootPath = overrides?.rootPath ?? env.rootPath;
  // A `cwd` override is resolved like the tool's own argument: relative means "under the root".
  // Passing `{ cwd: "src" }` straight through made the containment check read it as an ABSOLUTE
  // path outside the workspace, so a legitimate subdirectory diagnosed as a traversal.
  const cwd = overrides?.cwd ? path.resolve(rootPath, overrides.cwd) : rootPath;
  return {
    rootPath,
    cwd,
    home: overrides?.home ?? home,
    env: overrides?.env ?? envVars,
    path,
    coreEnv: env,
  };
}
