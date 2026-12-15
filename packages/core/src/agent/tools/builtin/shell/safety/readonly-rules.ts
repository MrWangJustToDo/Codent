/**
 * Declarative command-safety specs — the single registry behind read-only classification and
 * path-operand extraction.
 *
 * Each command has ONE `CommandSpec` entry that owns:
 *   - its option policy (`allow-list` for commands whose flags can write/execute, `deny-list` for
 *     simple read-only commands whose option space is known non-mutating),
 *   - its invocation-level guard when arity/subcommand/script decides safety,
 *   - its path-operand mode (`operands`, `pattern-first`, find starting points, git dirs, …).
 *
 * Option parsing is generic (`option-values.ts`): an allow-list entry never enumerates "mutating
 * flags" — it lists the flags that ARE safe, so every new/unknown option fails closed. Adding a
 * read-only command or an option is therefore a data edit here, not a new branch in the analyzer.
 */

import {
  awkInvocationMutates,
  hasDenyOption,
  parseDenyInvocation,
  parseInvocation,
  sedInvocationMutates,
  type DenyOptionValue,
  type OptionSpec,
  type ParsedInvocation,
} from "./option-values.js";
import {
  ACK_OPTION_VALUES,
  AG_OPTION_VALUES,
  AWK_OPTIONS,
  COLUMN_OPTION_VALUES,
  DATE_OPTION_VALUES,
  DIFF_OPTION_VALUES,
  DU_OPTION_VALUES,
  ESLINT_OPTION_VALUES,
  FILE_OPTIONS,
  FIND_OPTIONS,
  GREP_OPTION_VALUES,
  HOSTNAME_OPTIONS,
  JQ_OPTIONS,
  PRETTIER_OPTION_VALUES,
  RG_OPTION_VALUES,
  SED_OPTIONS,
  SORT_OPTIONS,
  TREE_OPTIONS,
  TSC_OPTIONS,
  WC_OPTION_VALUES,
} from "./readonly-option-sets.js";

// ============================================================================
// Types
// ============================================================================

export type OptionPolicy =
  | {
      mode: "allow-list";
      /** Safe options by exact spelling; unknown options fail closed. */
      allowed: Readonly<Record<string, OptionSpec>>;
      /** Extra whole-invocation script/program check after option parsing. */
      scriptCheck?: (parsed: ParsedInvocation) => boolean;
    }
  | {
      mode: "deny-list";
      /** Predicate for flags/scripts that turn a simple command into a writer/executor. */
      mutatingOptions?: (tokens: string[]) => boolean;
      /** Option value specs for path extraction (and effects/module loading options). */
      optionValues?: Readonly<Record<string, DenyOptionValue>>;
      /** Fail closed on any option not present in `optionValues` (explicit option-space tools). */
      rejectUnknownOptions?: boolean;
    };

export interface CommandSpec {
  /** Eligible for read-only classification (write ops are false; unknown names have no spec). */
  readOnly: boolean;
  /** Filesystem write command (feeds `anyWriteOp` even when not read-only). */
  writeOp?: boolean;
  /** Whole-invocation read-only guard (subcommand/arity). */
  guard?: (tokens: string[]) => boolean;
  options: OptionPolicy;
  /** Whether path operands are inspected for containment. */
  pathBearing?: boolean;
  /** Custom operand extraction (find/grep/git); generic extraction is used when absent. */
  extractPaths?: (tokens: string[]) => string[];
  /** Drop the first positional operand as a program unless an option supplies it. */
  programPositional?: boolean;
  programOptions?: readonly string[];
  /** Drop the first positional operand as a search pattern unless `-e`/`-f` supplies it. */
  patternFirst?: boolean;
  /**
   * Options that put a pattern-first command into a zero-pattern mode (`rg --files`,
   * `rg --type-list`), where the first positional operand is a path instead of a pattern.
   */
  patternOptionalOptions?: readonly string[];
  /** Ignore `+mode` operands (chmod's first positional is a mode, not a path). */
  skipPlusOperands?: boolean;
  /** Whether `--` ends all option parsing (false for find, whose predicates follow `--`). */
  dashDashEndsOptions?: boolean;
}

// ============================================================================
// Shared helpers
// ============================================================================

function positionalArgs(tokens: string[]): string[] {
  return tokens.slice(1).filter((token) => token !== "" && !token.startsWith("-"));
}

/** `--output[=FILE]` makes a read-only git command create a file; `--output-indicator-*` is not. */
function writesGitFile(token: string): boolean {
  return token === "--output" || token.startsWith("--output=");
}

const GIT_READONLY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "log",
  "diff",
  "show",
  "blame",
  "rev-parse",
  "ls-files",
  "ls-tree",
  "cat-file",
  "describe",
  "shortlog",
  "whatchanged",
  "merge-base",
  "name-rev",
  "show-ref",
  "for-each-ref",
  "rev-list",
  "cherry",
  "count-objects",
]);

const GIT_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set(["-C", "--git-dir", "--work-tree", "--namespace"]);
const GIT_EXEC_OPTIONS: ReadonlySet<string> = new Set(["-c", "--config-env", "--exec-path"]);
const GIT_SUBCOMMAND_EXEC_OPTIONS: ReadonlySet<string> = new Set([
  "--ext-diff",
  "--textconv",
  "--filters",
  "--open-files-in-pager",
  "--pager",
  "--upload-pack",
  "--receive-pack",
  "--exec",
]);

function isGitSubcommandExecOption(token: string): boolean {
  if (GIT_SUBCOMMAND_EXEC_OPTIONS.has(token)) return true;
  if (token.startsWith("--open-files-in-pager=") || token.startsWith("--pager=")) return true;
  if (token.startsWith("--upload-pack=") || token.startsWith("--receive-pack=")) return true;
  if (token.startsWith("--exec=") || token.startsWith("--textconv=")) return true;
  return token.startsWith("-O");
}

function gitSubcommand(tokens: string[]): { sub: string; args: string[] } | null {
  let i = 1;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (!token.startsWith("-")) break;
    if (GIT_EXEC_OPTIONS.has(token) || token.startsWith("--config-env=") || token.startsWith("--exec-path=")) {
      return null;
    }
    if (GIT_GLOBAL_VALUE_OPTIONS.has(token)) {
      i += 2;
      continue;
    }
    i += 1;
  }
  const sub = tokens[i];
  if (!sub) return null;
  return { sub: sub.toLowerCase(), args: tokens.slice(i + 1) };
}

function gitReadOnly(tokens: string[]): boolean {
  const split = gitSubcommand(tokens);
  if (!split) return false;
  const { sub, args } = split;
  if (args.some(isGitSubcommandExecOption)) return false;
  // `--output[=FILE]` writes a file on EVERY read-only-looking git subcommand (diff/log/show/
  // reflog/...). Checking it once at the entry keeps a newly added subcommand branch from
  // forgetting the guard.
  if (args.some(writesGitFile)) return false;
  if (GIT_READONLY_SUBCOMMANDS.has(sub)) return true;

  const firstWord = (args[0] ?? "").toLowerCase();
  const operands = positionalArgs(["git", ...args]);
  switch (sub) {
    case "branch":
      return gitBranchReadOnly(args);
    case "tag": {
      if (args.some((token) => /^-[dasfu]$/.test(token) || token === "--delete")) return false;
      const listing = args.some(
        (token) =>
          token === "-l" ||
          token === "--list" ||
          token === "-n" ||
          token.startsWith("--contains") ||
          token.startsWith("--points-at") ||
          token.startsWith("--sort") ||
          token.startsWith("--merged") ||
          token.startsWith("--no-merged")
      );
      return listing || operands.length === 0;
    }
    case "config": {
      const mutating = [
        "--unset",
        "--unset-all",
        "--add",
        "--replace-all",
        "--rename-section",
        "--remove-section",
        "--edit",
        "-e",
      ];
      const shape = args.filter(
        (token) => !["--global", "--system", "--local", "--worktree", "-f", "--file"].includes(token)
      );
      if (shape.some((token) => mutating.includes(token))) return false;
      const reads = shape.some(
        (token) =>
          token === "--get" || token === "--get-all" || token === "--get-regexp" || token === "--list" || token === "-l"
      );
      if (reads) return true;
      return positionalArgs(["git", ...shape]).length <= 1;
    }
    case "remote":
      return operands.length === 0 || firstWord === "show" || firstWord === "get-url";
    case "stash":
      return firstWord === "list" && !args.some(writesGitFile);
    case "reflog":
      return firstWord === "" || firstWord === "show" || firstWord.startsWith("-");
    default:
      return false;
  }
}

const GIT_DIR_OPTIONS = new Set(["-C", "--git-dir", "--work-tree"]);

// Options that write files or load executable JS/config/plugin/parser modules. Selecting them from
// the command line executes arbitrary code in the analyzer's host, so they always require approval.
const ESLINT_UNSAFE_OPTIONS = [
  "--fix",
  "--cache",
  "--cache-location",
  "--cache-file",
  "-o",
  "--output-file",
  "--config",
  "-c",
  "--rulesdir",
  "--resolve-plugins-relative-to",
  "--plugin",
  "--parser",
  "--format",
  "-f",
  "--init",
  "--mcp",
  "--inspect-config",
  "--suppress-all",
  "--prune-suppressions",
  "--suppressions-location",
] as const;

const PRETTIER_UNSAFE_OPTIONS = [
  "--write",
  "-w",
  "--cache",
  "--cache-location",
  "--config",
  "--plugin",
  "--plugin-search-dir",
  "--plugin-search-dirs",
] as const;

function gitDirectoryOperands(tokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (GIT_DIR_OPTIONS.has(token)) {
      // These options take the next argv entry unconditionally — even a value beginning with `-`
      // (`git -C -../../../etc status`). Skipping option-looking values dropped the path entirely.
      const value = tokens[i + 1];
      if (value !== undefined) {
        out.push(value);
        i += 1;
      }
    } else if (token.startsWith("--git-dir=") || token.startsWith("--work-tree=")) {
      out.push(token.slice(token.indexOf("=") + 1));
    } else if (token.startsWith("-C") && token.length > 2) {
      out.push(token.slice(2));
    }
  }
  return out;
}

function gitConfigFileOperands(tokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "-f" || token === "--file") {
      const value = tokens[i + 1];
      if (value !== undefined) {
        out.push(value);
        i += 1;
      }
      continue;
    }
    if (token.startsWith("--file=")) out.push(token.slice("--file=".length));
    else if (token.startsWith("-f") && token.length > 2) out.push(token.slice(2));
  }
  return out;
}

function gitOutputFileOperands(tokens: string[]): string[] {
  const out: string[] = [];
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token === "--output") {
      const value = tokens[i + 1];
      if (value !== undefined) {
        out.push(value);
        i += 1;
      }
    } else if (token.startsWith("--output=")) {
      out.push(token.slice("--output=".length));
    }
  }
  return out;
}

function gitPathOperands(tokens: string[]): string[] {
  const args = tokens.slice(1).filter((item) => !item.startsWith("-"));
  return Array.from(
    new Set([
      ...args,
      ...gitDirectoryOperands(tokens),
      ...gitConfigFileOperands(tokens),
      ...gitOutputFileOperands(tokens),
    ])
  );
}

function findStartingPoints(tokens: string[]): string[] {
  let i = 1;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (token === "--") {
      i += 1;
      break;
    }
    if (token === "-L" || token === "-H" || token === "-P") {
      i += 1;
      continue;
    }
    if (token === "-D") {
      i += 2;
      continue;
    }
    if (/^-O[0-9]?$/.test(token)) {
      i += 1;
      continue;
    }
    break;
  }
  const paths: string[] = [];
  for (; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (token.startsWith("-") || token === "(" || token === "!" || token === "," || token === ")") break;
    paths.push(token);
  }
  // No starting point means the invocation reads from the current directory; return "." so the
  // analyzer checks that cwd's containment (an external cwd still asks) instead of seeing no path.
  return paths.length > 0 ? paths : ["."];
}

function gitBranchReadOnly(args: string[]): boolean {
  // Explicit read-only allow-list for `git branch`: listing options plus their optional patterns.
  // Anything else (create/delete/move/copy/upstream/edit-description/unknown) fails closed.
  const listFlags = new Set(["-l", "--list"]);
  const booleanFlags = new Set([
    "-a",
    "--all",
    "-r",
    "--remotes",
    "-v",
    "--verbose",
    "-vv",
    "-q",
    "--quiet",
    "--show-current",
    "--no-color",
    "--color",
    "--column",
    "--no-column",
    "--abbrev",
    "--no-abbrev",
    "--no-track",
    "--omit-empty",
    "--ignore-case",
    "-i",
  ]);
  const valueOptions = new Set([
    "--sort",
    "--contains",
    "--no-contains",
    "--merged",
    "--no-merged",
    "--points-at",
    "--format",
    "--color",
    "--column",
  ]);
  const valuePrefixes = [
    "--sort=",
    "--contains=",
    "--no-contains=",
    "--merged=",
    "--no-merged=",
    "--points-at=",
    "--format=",
    "--color=",
    "--column=",
  ];
  let listMode = false;
  const operands: string[] = [];
  let i = 0;
  let optionsEnded = false;
  while (i < args.length) {
    const token = args[i]!;
    if (!optionsEnded && token === "--") {
      optionsEnded = true;
      i += 1;
      continue;
    }
    if (!optionsEnded && token.startsWith("-")) {
      if (listFlags.has(token)) {
        listMode = true;
        i += 1;
        continue;
      }
      if (booleanFlags.has(token)) {
        i += 1;
        continue;
      }
      if (valuePrefixes.some((prefix) => token.startsWith(prefix))) {
        i += 1;
        continue;
      }
      if (valueOptions.has(token)) {
        const next = args[i + 1];
        i += next !== undefined && !next.startsWith("-") ? 2 : 1;
        continue;
      }
      if (/^-[a-z]+$/.test(token)) {
        // Clusters of short listing flags (e.g. `-av`, `-rv`).
        const chars = token.slice(1).split("");
        if (chars.every((ch) => "arvql".includes(ch))) {
          if (chars.includes("l")) listMode = true;
          i += 1;
          continue;
        }
      }
      return false;
    }
    operands.push(token);
    i += 1;
  }
  return operands.length === 0 || listMode;
}

// ============================================================================
// Spec builders
// ============================================================================

const NO_OPTIONS: OptionPolicy = { mode: "deny-list" };

function readOnly(extra: Partial<CommandSpec> = {}): CommandSpec {
  return { readOnly: true, options: NO_OPTIONS, ...extra };
}

function readOnlyPath(extra: Partial<CommandSpec> = {}): CommandSpec {
  return { readOnly: true, options: NO_OPTIONS, pathBearing: true, ...extra };
}

function writeOp(extra: Partial<CommandSpec> = {}): CommandSpec {
  return { readOnly: false, writeOp: true, options: NO_OPTIONS, pathBearing: true, ...extra };
}

function denyOptions(
  mutatingOptions: (tokens: string[]) => boolean,
  optionValues?: Record<string, DenyOptionValue>
): Extract<OptionPolicy, { mode: "deny-list" }> {
  return { mode: "deny-list", mutatingOptions, ...(optionValues ? { optionValues } : {}) };
}

function commandQueryOnly(tokens: string[]): boolean {
  let i = 1;
  let query = false;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (token === "--") return false;
    if (/^-[vVp]+$/.test(token)) {
      if (token.includes("v") || token.includes("V")) query = true;
      i += 1;
      continue;
    }
    break;
  }
  if (!query) return false;
  // `-v`/`-V` only queries the names that follow; there must be at least one and no further
  // options/command execution spelling.
  const names = tokens.slice(i);
  if (names.length === 0) return false;
  return names.every((name) => name !== "--" && !name.startsWith("-"));
}

/** Whether a parsed tsc invocation actually keeps `--noEmit` enabled (never emits files). */
function tscReadOnly(parsed: ParsedInvocation): boolean {
  const noEmit = parsed.options.filter((option) => option.name === "--noEmit");
  if (noEmit.length === 0) return false;
  return noEmit.every((option) => option.values.length === 0 || option.values.every((value) => value === "true"));
}

// ============================================================================
// The registry
// ============================================================================

export const COMMAND_SPECS: Readonly<Record<string, CommandSpec>> = {
  // ---- filesystem write operations (path args inspected, always writes) ----
  rm: writeOp(),
  cp: writeOp(),
  mv: writeOp(),
  mkdir: writeOp(),
  touch: writeOp(),
  chmod: writeOp({ skipPlusOperands: true }),
  chown: writeOp(),
  copy: writeOp(),
  del: writeOp(),
  erase: writeOp(),
  md: writeOp(),
  move: writeOp(),
  rd: writeOp(),
  ren: writeOp(),
  rename: writeOp(),
  rmdir: writeOp(),

  // ---- cd (exact root containment handled by the analyzer) ----
  cd: { readOnly: false, options: NO_OPTIONS, pathBearing: true },

  // ---- read-only file inspection / transforms ----
  ls: readOnlyPath(),
  cat: readOnlyPath(),
  head: readOnlyPath(),
  tail: readOnlyPath(),
  wc: readOnlyPath({ options: { mode: "deny-list", optionValues: WC_OPTION_VALUES } }),
  stat: readOnlyPath(),
  file: readOnlyPath({ options: { mode: "allow-list", allowed: FILE_OPTIONS } }),
  readlink: readOnlyPath(),
  realpath: readOnlyPath(),
  du: readOnlyPath({ options: { mode: "deny-list", optionValues: DU_OPTION_VALUES } }),
  df: readOnlyPath(),
  hexdump: readOnlyPath(),
  od: readOnlyPath(),
  strings: readOnlyPath(),
  cut: readOnlyPath(),
  tr: readOnly(),
  md5sum: readOnlyPath(),
  sha1sum: readOnlyPath(),
  sha256sum: readOnlyPath(),
  sha512sum: readOnlyPath(),
  base64: readOnlyPath(),
  dir: readOnlyPath(),
  type: readOnlyPath(),
  more: readOnlyPath(),
  findstr: readOnlyPath(),
  where: readOnly(),
  tasklist: readOnly(),

  // Grep-family: first positional is the pattern unless -e/-f supplies one.
  grep: readOnlyPath({
    patternFirst: true,
    options: denyOptions(() => false, GREP_OPTION_VALUES),
  }),
  diff: readOnlyPath({ options: { mode: "deny-list", optionValues: DIFF_OPTION_VALUES } }),
  column: readOnlyPath({ options: { mode: "deny-list", optionValues: COLUMN_OPTION_VALUES } }),
  rg: readOnlyPath({
    patternFirst: true,
    patternOptionalOptions: ["--files", "--type-list"],
    options: denyOptions(
      (tokens) => hasDenyOption(tokens, RG_OPTION_VALUES, ["--pre", "--pager", "-z", "--search-zip"]),
      RG_OPTION_VALUES
    ),
  }),
  ag: readOnlyPath({
    patternFirst: true,
    options: denyOptions((tokens) => hasDenyOption(tokens, AG_OPTION_VALUES, ["--pager"]), AG_OPTION_VALUES),
  }),
  ack: readOnlyPath({
    patternFirst: true,
    options: denyOptions((tokens) => hasDenyOption(tokens, ACK_OPTION_VALUES, ["--pager"]), ACK_OPTION_VALUES),
  }),

  // Complex tools: allow-list modes so unknown flags fail closed.
  tree: readOnlyPath({
    options: { mode: "allow-list", allowed: TREE_OPTIONS },
  }),
  find: readOnlyPath({
    options: { mode: "allow-list", allowed: FIND_OPTIONS },
    extractPaths: findStartingPoints,
    dashDashEndsOptions: false,
  }),
  sed: readOnlyPath({
    options: { mode: "allow-list", allowed: SED_OPTIONS, scriptCheck: (parsed) => !sedInvocationMutates(parsed) },
    programPositional: true,
    programOptions: ["-e", "--expression"],
  }),
  awk: readOnlyPath({
    options: { mode: "allow-list", allowed: AWK_OPTIONS, scriptCheck: (parsed) => !awkInvocationMutates(parsed) },
    programPositional: true,
    programOptions: ["-e", "--source"],
  }),
  jq: readOnlyPath({
    options: { mode: "allow-list", allowed: JQ_OPTIONS },
    programPositional: true,
    programOptions: ["-f", "--from-file"],
  }),
  sort: readOnlyPath({
    options: { mode: "allow-list", allowed: SORT_OPTIONS },
  }),

  // Guards on operand count / mode.
  xxd: readOnlyPath({ guard: (tokens) => positionalArgs(tokens).length <= 1 }),
  uniq: readOnlyPath({ guard: (tokens) => positionalArgs(tokens).length <= 1 }),
  hostname: readOnly({
    options: { mode: "allow-list", allowed: HOSTNAME_OPTIONS },
    guard: (tokens) => positionalArgs(tokens).length === 0,
  }),
  command: readOnly({ guard: commandQueryOnly }),
  tsc: readOnlyPath({
    options: { mode: "allow-list", allowed: TSC_OPTIONS, scriptCheck: tscReadOnly },
  }),
  env: readOnly({
    guard: (tokens) => tokens.slice(1).every((token) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)),
  }),
  git: readOnlyPath({
    guard: gitReadOnly,
    extractPaths: gitPathOperands,
    options: { mode: "deny-list" },
  }),

  // Simple read-only commands with deny-listed mutating flags (parsed sequentially so attached
  // and clustered spellings such as `-s@0`, `-us@0`, `-oout.txt` and `-cw` are caught too).
  date: readOnlyPath({
    options: denyOptions((tokens) => hasDenyOption(tokens, DATE_OPTION_VALUES, ["-s", "--set"]), DATE_OPTION_VALUES),
  }),
  eslint: readOnlyPath({
    options: {
      ...denyOptions(
        (tokens) => hasDenyOption(tokens, ESLINT_OPTION_VALUES, ESLINT_UNSAFE_OPTIONS),
        ESLINT_OPTION_VALUES
      ),
      rejectUnknownOptions: true,
    },
  }),
  prettier: readOnlyPath({
    options: {
      ...denyOptions(
        (tokens) => hasDenyOption(tokens, PRETTIER_OPTION_VALUES, PRETTIER_UNSAFE_OPTIONS),
        PRETTIER_OPTION_VALUES
      ),
      rejectUnknownOptions: true,
    },
  }),

  // ---- plain read-only commands (no path axis) ----
  pwd: readOnly(),
  echo: readOnly(),
  printf: readOnly(),
  which: readOnly(),
  help: readOnly(),
  uname: readOnly(),
  dirname: readOnly(),
  basename: readOnly(),
  ps: readOnly(),
  id: readOnly(),
  whoami: readOnly(),
  free: readOnly(),
  printenv: readOnly(),
  sleep: readOnly(),
  expr: readOnly(),
  seq: readOnly(),
  yes: readOnly(),
  true: readOnly(),
  test: readOnly(),

  // ---- version/list probes keyed by normalized prefix ----
  "node -v": readOnly(),
  "node --version": readOnly(),
  "npm -v": readOnly(),
  "npm --version": readOnly(),
  "pnpm -v": readOnly(),
  "pnpm --version": readOnly(),
  "yarn -v": readOnly(),
  "yarn --version": readOnly(),
  "python -V": readOnly(),
  "python --version": readOnly(),
  "pnpm list": readOnly(),
  "npm ls": readOnly(),
};

export function getCommandSpec(name: string): CommandSpec | undefined {
  return COMMAND_SPECS[name.toLowerCase()];
}

function specForInvocation(normalized: string, prefix: string[], tokens: string[]): CommandSpec | undefined {
  const name = tokens[0]?.toLowerCase() ?? "";
  return COMMAND_SPECS[name] ?? COMMAND_SPECS[normalized] ?? COMMAND_SPECS[prefix.join(" ")];
}

/** Whether an invocation carries an option/script that mutates or executes. */
function optionPolicyAllows(spec: CommandSpec, tokens: string[]): boolean {
  if (spec.options.mode === "allow-list") {
    const parsed = parseInvocation(tokens, spec.options.allowed, {
      dashDashEndsOptions: spec.dashDashEndsOptions !== false,
    });
    if (parsed.unknownOptions.length > 0) return false;
    if (parsed.options.some((option) => option.effect !== "read")) return false;
    if (spec.options.scriptCheck && !spec.options.scriptCheck(parsed)) return false;
    return true;
  }
  if (spec.options.mutatingOptions?.(tokens) ?? false) return false;
  if (spec.options.optionValues) {
    const parsed = parseDenyInvocation(tokens, spec.options.optionValues);
    if (parsed.ambiguousOptions.length > 0) return false;
    if (spec.options.rejectUnknownOptions) {
      for (const option of parsed.occurrences) {
        if (!Object.hasOwn(spec.options.optionValues, option.canonical)) return false;
      }
    }
  }
  return true;
}

/** Whether an invocation is read-only under its declarative spec. */
export function isReadOnlyInvocation(normalized: string, prefix: string[], tokens: string[]): boolean {
  const spec = specForInvocation(normalized, prefix, tokens);
  if (!spec?.readOnly) return false;
  if (spec.guard && !spec.guard(tokens)) return false;
  return optionPolicyAllows(spec, tokens);
}

export function isWriteOpCommand(name: string): boolean {
  return getCommandSpec(name)?.writeOp === true;
}

// ============================================================================
// Exports
// ============================================================================
