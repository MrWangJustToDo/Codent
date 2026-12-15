/**
 * Command analyzer — build a structured safety report for a shell command.
 *
 * Pure functions + injected context (root/cwd/home/env/path). All runtime
 * access flows through the injected {@link CommandAnalysisContext}, which is
 * constructed from CoreEnv by {@link createAnalysisContext} — no direct
 * `process`/`os`/global access (runtime-agnostic).
 *
 * Command classification is declarative (`readonly-rules.ts` + `option-values.ts`); path
 * resolution decodes complete shell words (`shell-word.ts`), rejects unquoted brace/extglob
 * expansion, expands `~`/`$VAR`, resolves `..` via realpath before normalization, checks the real
 * target behind symlinks (failing closed when the host has no usable realpath capability), and
 * tracks `cd` across commands ONLY on the unconditional sequential/`&&` path after a stat-confirmed
 * directory target. The grammar-less fallback shares the same analyzer pass.
 */

import { toPosixPathKey } from "../../../../../utils/posix-path.js";

import { canonicalizeCommandName, commandName, commandPrefix } from "./command-arity.js";
import {
  extractCommandTree,
  extractTreeEnvAssignmentKeys,
  parseCommandTree,
  resolveShellKind,
} from "./command-parser.js";
import { hasCommandSubstitution, tokenizeCommandEntries } from "./command-tokenizer.js";
import { inlineEnvAssignmentKeys } from "./env-override-safety.js";
import { isPathBearingCommand, pathArgs } from "./path-args.js";
import { isReadOnlyInvocation, isWriteOpCommand } from "./readonly-rules.js";
import { BENIGN_REDIRECTION, hasWriteRedirectionAcrossCommands, readRedirectionTargets } from "./redirection.js";
import { decodeShellWord, isWindowsShellKind } from "./shell-word.js";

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
// Path argument expansion
// ============================================================================

interface HomeExpansion {
  value: string;
  unresolvable: boolean;
}

/** Expand `~` / `~/...`; any other `~name`, `~+`, `~-` is dynamic and must fail closed. */
function homeExpand(text: string, ctx: CommandAnalysisContext): HomeExpansion {
  if (!text.startsWith("~")) return { value: text, unresolvable: false };
  if (!ctx.home) return { value: text, unresolvable: true };
  if (text === "~") return { value: ctx.home, unresolvable: false };
  if (text === "~/") return { value: ctx.home, unresolvable: false };
  if (text.startsWith("~/") || text.startsWith("~\\")) {
    return { value: concatRawPath(ctx, ctx.home, text.slice(2)), unresolvable: false };
  }
  return { value: text, unresolvable: true };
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

/** True when the argument cannot be statically resolved to a concrete path. */
function isDynamicArg(text: string, shellKind: ShellKind | undefined): boolean {
  if (text.startsWith("(") || text.startsWith("@(")) return true;
  if (text.includes("$(") || text.includes("${") || text.includes("`") || text.includes("$")) return true;
  // cmd.exe expands `%VAR%` and (with delayed expansion) `!VAR!`; neither can be resolved
  // statically to a concrete path, so any such spelling fails closed instead of looking internal.
  if (shellKind === "cmd" && (text.includes("%") || text.includes("!"))) return true;
  return false;
}

interface ExpandedArg {
  value?: string;
  unresolvable: boolean;
}

/**
 * Decode one complete shell word (all quote segments concatenated, escapes resolved), then
 * expand environment/home. Incomplete quoting, dynamic expressions and non-standard `~` forms
 * are unresolvable rather than guessed at.
 */
function expandArg(rawArg: string, ctx: CommandAnalysisContext): ExpandedArg {
  // Unquoted brace/extglob expansion can synthesize arbitrary paths (`{/etc/passwd,/etc/shadow}`);
  // fail closed rather than treating the literal braces as a single relative filename.
  if (hasUnquotedShellExpansion(rawArg)) return { unresolvable: true };
  const decoded = decodeShellWord(rawArg, { shellKind: ctx.shellKind });
  if (!decoded.complete) return { unresolvable: true };
  // `$`/`$(...)`/backticks are treated as dynamic even when quoting/escaping made them literal:
  // over-approximating a literal path as external only costs an approval, never grants one.
  if (isDynamicArg(rawArg, ctx.shellKind) || isDynamicArg(decoded.value, ctx.shellKind)) {
    return { unresolvable: true };
  }
  if (isWindowsShellKind(ctx.shellKind)) {
    const value = decoded.value;
    // A leading backslash is the root of the current drive in cmd/PowerShell — not a relative
    // path under the workspace. Treat it as unresolvable/external rather than guessing the drive.
    if (value.startsWith("\\") && !value.startsWith("\\\\")) return { unresolvable: true };
    // Windows shells keep `\` as a path separator. A RELATIVE word carrying backslashes cannot be
    // proven to name the same path under a POSIX-flavoured host path resolver, so fail closed
    // instead of letting a lexical "inside" verdict stand in for the real target.
    const absoluteWindows = /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\");
    if (!absoluteWindows && (/^[A-Za-z]:/.test(value) || value.includes("\\"))) return { unresolvable: true };
  }
  const envExpanded = envExpand(decoded.value, ctx);
  if (envExpanded.includes("$")) return { unresolvable: true };
  // Tilde expansion only applies to an unquoted/unescaped leading `~`; a quoted `~` that survived
  // decoding is a literal filename segment. Treat the ambiguous form conservatively rather than
  // expanding it to the user's home directory.
  if (envExpanded.startsWith("~") && !rawArg.startsWith("~")) return { unresolvable: true };
  const home = homeExpand(envExpanded, ctx);
  if (home.unresolvable || home.value.includes("$")) return { unresolvable: true };
  return { value: home.value, unresolvable: false };
}

function hasGlobMeta(text: string): boolean {
  return /[?*[]/.test(text);
}

/** True when a decoded path contains a `..` segment (which must be resolved before normalization). */
function hasParentTraversal(text: string): boolean {
  return /(^|[\\/])\.\.([\\/]|$)/.test(text);
}

/** Join without normalizing, preserving `..` and symlink resolution semantics for realpath. */
function concatRawPath(ctx: CommandAnalysisContext, base: string, text: string): string {
  if (text === "") return base;
  if (base === "") return text;
  const sep = ctx.path.getSep();
  const baseEnds = base.endsWith("/") || base.endsWith("\\");
  return baseEnds ? `${base}${text}` : `${base}${sep}${text}`;
}

/**
 * Detect shell constructs that expand one word into other paths and are not resolved by the static
 * analyzer: unquoted brace expansion (`{a,b}`, `{1..9}`) and extglob (`@(a|b)`, `!(...)`, …).
 * Quoted or escaped braces are literal and do not trigger this.
 */
function hasUnquotedShellExpansion(raw: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let braceDepth = 0;
  let braceHasExpansion = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "\\" && !inSingle) {
      const next = raw[i + 1];
      if (!inDouble || next === "$" || next === "`" || next === '"' || next === "\\" || next === "\n") {
        i += 1;
        continue;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '"') inDouble = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if ((ch === "?" || ch === "@" || ch === "!" || ch === "+" || ch === "*") && raw[i + 1] === "(") {
      return true;
    }
    if (ch === "{") {
      if (braceDepth === 0) braceHasExpansion = false;
      braceDepth += 1;
      continue;
    }
    if (ch === "}") {
      if (braceDepth > 0) {
        if (braceHasExpansion) return true;
        braceDepth -= 1;
      }
      continue;
    }
    if (braceDepth > 0) {
      if (ch === ",") braceHasExpansion = true;
      else if (ch === "." && raw[i + 1] === ".") {
        braceHasExpansion = true;
        i += 1;
      }
    }
  }
  return braceDepth > 0 && braceHasExpansion;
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
 * status for a command whose declarative spec admits it as read-only and which is
 * not a write op, carries no write redirection, and whose path arguments stay inside the
 * project root. It must never grant write or external-dir status, and anything it cannot
 * confidently classify stays as it was — unrecognised commands are simply not read-only, so
 * they keep the conservative outcome.
 */
export async function analyzeCommand(command: string, ctx: CommandAnalysisContext): Promise<CommandSafetyReport> {
  const shellKind = ctx.shellKind ?? (await resolveShellKind(ctx.coreEnv));
  const analysisCtx: CommandAnalysisContext = ctx.shellKind === shellKind ? ctx : { ...ctx, shellKind };

  // `unknown` means the host did not report a shell. Try the grammar anyway — plenty of hosts
  // are bash and simply do not advertise it — but only trust a *productive* parse. If the
  // bash grammar finds nothing, the command is more likely some other shell's syntax, so fall
  // through to the tables rather than reporting an empty (and therefore always-ask) report.
  if (shellKind === "bash" || shellKind === "unknown") {
    const tree = ctx.coreEnv ? await parseCommandTree(command, ctx.coreEnv) : null;
    if (tree) {
      const { commands: parsed, treeRedirectEffects } = extractCommandTree(tree);
      // A command substitution is itself a command that runs, and the substitution body is
      // what carries the risk (`echo "$(rm -rf x)"`). The bash grammar does surface it, so
      // requiring the parse to have found it is a cheap consistency check: if it did not — a
      // grammar that is older or narrower than the syntax in use — the parse is not
      // trustworthy for this string, and the token table view is the conservative answer even
      // for a reported `bash`.
      const substitutionsCovered = !hasCommandSubstitution(command) || parsed.length > 1;
      // Extglob like `@(a|b)` makes the bash grammar produce an ERROR node that drops the argument
      // from the command tokens. Treat an unquoted expansion + parse error as untrustworthy and
      // take the fail-closed token view instead of analysing the truncated AST.
      const expansionParseGap = tree.rootNode.hasError && hasUnquotedShellExpansion(command);
      if ((parsed.length > 0 || shellKind === "bash") && substitutionsCovered && !expansionParseGap) {
        return await analyzeParsedCommands(parsed, command, analysisCtx, {
          inlineEnvOverrides: extractTreeEnvAssignmentKeys(tree),
          globalWriteRedirection: treeRedirectEffects.writeRedirection,
          globalReadTargets: treeRedirectEffects.readTargets,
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
  const entries = tokenizeCommandEntries(command, { shellKind });
  // The fallback has no AST control-flow information. Track `cd` across commands only when the
  // raw string is a flat sequential chain: no subshell parentheses, pipes, `||`, background `&`,
  // control-flow keywords, or substitutions. Anything else keeps cwd unknown (fail-closed).
  // Control-flow keywords are matched case-insensitively: PowerShell/cmd keywords (IF, ForEach,
  // While, …) are case-insensitive.
  const fallbackChainSafe =
    !/[()|`]/.test(command) &&
    !/\|\|/.test(command) &&
    !command.replace(/&&/g, "").includes("&") &&
    !/\$\(/.test(command) &&
    !/\b(?:if|then|elif|else|fi|for|foreach|do|done|while|until|case|switch|esac|select|function|begin|process|end|trap|try|catch|finally)\b/i.test(
      command
    );
  // A `cd` may update the tracked cwd only when the command itself runs unconditionally: at the
  // start of the line or after `;` / newline. A `cd` on the right of `&&`/`||`, in a pipeline or
  // background list, or inside a substitution is conditional/subshell and must not seed cwd.
  const unconditionalConnector = (connector: (typeof entries)[number]["connector"]): boolean =>
    connector === "start" || connector === ";" || connector === "\n";
  const fallbackCommands: ParsedCommand[] = entries.map((entry) => ({
    tokens: entry.tokens,
    source: entry.tokens.join(" "),
    cwdUpdateSafe: fallbackChainSafe && !entry.substitution && unconditionalConnector(entry.connector),
  }));
  if (shellKind === "powershell" && command.includes("`")) {
    // PowerShell uses backtick as its escape character, while the fallback tokenizer's backtick
    // handling is bash command-substitution shaped. Treat any backtick conservatively as
    // unclassifiable rather than risk mis-splitting an escaped separator/quote.
    fallbackCommands.push({ tokens: ["__powershell_backtick__"], source: "`", cwdUpdateSafe: false });
  }
  const fallbackReport = await analyzeParsedCommands(fallbackCommands, command, analysisCtx, {
    // The tokenizer strips redirections, so `cmd.source` no longer carries them. Detect them
    // on the original string instead — but per segment, so a `>` that belongs to a different
    // command (or to PowerShell syntax) is not attributed to a read-only one.
    globalWriteRedirection: hasWriteRedirectionAcrossCommands(command),
    globalBackground: isBackgroundCommand(command, command),
    globalReadTargets: readRedirectionTargets(command, analysisCtx.shellKind),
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
 *
 * `unsupported` means the host exposed no usable `fs.realpath` (or a pre-capability remote echoed a
 * non-absolute value). Symlink containment cannot be verified there, so path resolution fails
 * closed — the same capability trade-off the mutation approval policy makes (all mutation asks).
 */
interface RealPathVerdict {
  path: string;
  /** The host refused the path because its real target leaves the workspace — never trust it. */
  escaped: boolean;
  /** No usable realpath capability; the path cannot be verified and must fail closed. */
  unsupported?: boolean;
  /** Target does not exist (ENOENT/not_found). */
  missing?: boolean;
}

function isAbsolutePathLike(ctx: CommandAnalysisContext, p: string): boolean {
  return ctx.path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

async function realPathOf(ctx: CommandAnalysisContext, candidate: string): Promise<RealPathVerdict> {
  const fs = ctx.coreEnv?.fs;
  if (!fs?.realpath) return { path: candidate, escaped: false, unsupported: true };
  try {
    // Call through `fs`: a host may implement `realpath` as a method, and a destructured reference
    // would lose its `this` (throwing a TypeError, which the catch would then read as an escape).
    const raw = await fs.realpath(candidate);
    if (typeof raw !== "string" || !isAbsolutePathLike(ctx, raw)) {
      return { path: candidate, escaped: false, unsupported: true };
    }
    return { path: ctx.path.normalize(raw), escaped: false };
  } catch (error) {
    const code = (error as { code?: unknown } | null | undefined)?.code;
    // A path that does not exist yet cannot contain a link to follow (and a write target is
    // legitimately absent). Every other failure is treated as an escape.
    if (code === "not_found" || code === "ENOENT") return { path: candidate, escaped: false, missing: true };
    return { path: candidate, escaped: true };
  }
}

type ResolvedCandidate =
  | { unresolvable: true; rawArg: string }
  | { unresolvable: false; rawArg: string; resolvedPath: string; external: boolean };

interface GlobBase {
  resolvedPrefix: string;
  parentResolved: string;
  /** Raw (un-normalized) parent path, so `..` can be passed to realpath before symlink resolution. */
  parentRaw: string;
  /** The wildcard follows a path segment partial name whose prefix resolves exactly to root. */
  rootAmbiguous: boolean;
}

function resolveAgainst(ctx: CommandAnalysisContext, cwd: string, text: string): string {
  if (text === "" || text === ".") return ctx.path.normalize(ctx.path.resolve(cwd, "."));
  return ctx.path.isAbsolute(text) ? ctx.path.normalize(text) : ctx.path.resolve(cwd, text);
}

/**
 * Work out the directory a glob can match in.
 *
 * `cat /repo*` has prefix `/repo` with the wildcard glued to the last segment: the match is in
 * `/` (a sibling `/repo-sibling` escapes), NOT inside `/repo`. Only a wildcard that directly
 * follows a separator (`/repo/*.txt`) searches inside that directory. A prefix that resolves
 * exactly to the workspace root while the wildcard is glued to it is conservatively treated as
 * ambiguous/external.
 */
function globBase(text: string, ctx: CommandAnalysisContext, cwd: string): GlobBase | undefined {
  const match = /[?*[]/.exec(text);
  if (!match || match.index === 0) return undefined;
  const prefix = text.slice(0, match.index);
  const prefixEndsWithSeparator = prefix.endsWith("/") || prefix.endsWith("\\");
  const parentText = prefixEndsWithSeparator ? prefix : ctx.path.dirname(prefix);
  const parentResolved = resolveAgainst(ctx, cwd, parentText);
  const resolvedPrefix = resolveAgainst(ctx, cwd, prefix);
  const parentRaw = isAbsolutePathLike(ctx, parentText) ? parentText : concatRawPath(ctx, cwd, parentText || ".");
  const rootAmbiguous =
    !prefixEndsWithSeparator &&
    toPosixPathKey(ctx.path.normalize(resolvedPrefix)) === toPosixPathKey(ctx.path.normalize(ctx.rootPath));
  return { resolvedPrefix, parentResolved, parentRaw, rootAmbiguous };
}

async function resolvePathArgument(
  rawArg: string,
  ctx: CommandAnalysisContext,
  cwd: string | undefined,
  cwdKnown: boolean,
  realRoot: string,
  options: { allowGlob: boolean }
): Promise<ResolvedCandidate> {
  if (!cwdKnown || cwd === undefined) return { unresolvable: true, rawArg };
  const expanded = expandArg(rawArg, ctx);
  if (expanded.unresolvable || expanded.value === undefined || expanded.value === "") {
    return { unresolvable: true, rawArg };
  }
  const value = expanded.value;

  if (hasGlobMeta(value)) {
    if (!options.allowGlob) return { unresolvable: true, rawArg };
    const base = globBase(value, ctx, cwd);
    if (!base) return { unresolvable: true, rawArg };
    // A wildcard glued to a prefix that resolves exactly to root can match siblings of root.
    if (base.rootAmbiguous) return { unresolvable: true, rawArg };
    const parentHasDotDot = hasParentTraversal(base.parentRaw);
    // A path with `..` must be given to realpath BEFORE normalization: lexical resolution drops
    // `link/..` instead of following the symlink first (`link -> /etc/sub`, `link/../passwd`).
    const parentTarget = parentHasDotDot ? base.parentRaw : base.parentResolved;
    const parentReal = await realPathOf(ctx, parentTarget);
    if (parentReal.unsupported) return { unresolvable: true, rawArg };
    if (parentHasDotDot && (parentReal.missing || parentReal.escaped)) {
      return { unresolvable: true, rawArg };
    }
    const external = parentHasDotDot
      ? parentReal.escaped || !containsPath(realRoot, parentReal.path, ctx.path)
      : !containsPath(ctx.rootPath, base.parentResolved, ctx.path) ||
        parentReal.escaped ||
        !containsPath(realRoot, parentReal.path, ctx.path);
    return { unresolvable: false, rawArg, resolvedPath: base.resolvedPrefix, external };
  }

  // Judge the REAL target, not the name: an absolute symlink committed in the repo
  // (`leak -> /etc/shadow`) is lexical-inside and would otherwise auto-approve its read.
  if (hasParentTraversal(value)) {
    const rawTarget = isAbsolutePathLike(ctx, value) ? value : concatRawPath(ctx, cwd, value);
    const real = await realPathOf(ctx, rawTarget);
    if (real.unsupported || real.missing || real.escaped) return { unresolvable: true, rawArg };
    const resolvedPath = ctx.path.normalize(real.path);
    return {
      unresolvable: false,
      rawArg,
      resolvedPath,
      external: !containsPath(realRoot, real.path, ctx.path),
    };
  }
  const resolvedPath = isAbsolutePathLike(ctx, value) ? ctx.path.normalize(value) : ctx.path.resolve(cwd, value);
  const real = await realPathOf(ctx, resolvedPath);
  if (real.unsupported) return { unresolvable: true, rawArg };
  return {
    unresolvable: false,
    rawArg,
    resolvedPath,
    external: real.escaped || !containsPath(realRoot, real.path, ctx.path),
  };
}

/** Confirm a `cd` target is an existing directory through the host filesystem. */
async function isConfirmedDirectory(ctx: CommandAnalysisContext, candidate: string): Promise<boolean> {
  const fs = ctx.coreEnv?.fs;
  if (!fs?.stat) return false;
  try {
    const stat = await fs.stat(candidate);
    return stat?.isDirectory === true;
  } catch {
    return false;
  }
}

type CdInvocation = { kind: "home" } | { kind: "path"; arg: string } | { kind: "unknown"; arg?: string };

/** Parse `cd` without letting options or `-` (previous directory) slip through as a path. */
function parseCdInvocation(tokens: string[]): CdInvocation {
  let i = 1;
  let sawDashDash = false;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (token === "--") {
      sawDashDash = true;
      i += 1;
      break;
    }
    // Any `cd` option (`-L`, `-P`, `-e`, or unknown) makes the invocation conservative: its
    // semantics are not tracked statically, so the analyzer marks cwd unknown.
    if (token.startsWith("-")) return { kind: "unknown", arg: token };
    break;
  }
  const rest = tokens.slice(i);
  if (rest.length === 0) return { kind: "home" };
  if (rest.length > 1) return { kind: "unknown", arg: rest[1] };
  const target = rest[0]!;
  if (target === "-") return { kind: "unknown", arg: target };
  if (!sawDashDash && target.startsWith("-")) return { kind: "unknown", arg: target };
  return { kind: "path", arg: target };
}

/**
 * Classify a list of parsed commands.
 *
 * Shared by the AST path and the fallback so both apply the identical read-only rule — a
 * second implementation is what would let the fallback drift permissive.
 */
async function analyzeParsedCommands(
  parsed: ParsedCommand[],
  originalCommand: string,
  ctx: CommandAnalysisContext,
  overrides: {
    globalWriteRedirection?: boolean;
    globalBackground?: boolean;
    globalReadTargets?: readonly string[];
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
  const pathCapabilityUnavailable = realRootProbe.unsupported === true || realCwdProbe?.unsupported === true;
  if (
    realCwdProbe &&
    (realCwdProbe.unsupported === true || realCwdProbe.escaped || !containsPath(realRoot, realCwdProbe.path, ctx.path))
  ) {
    anyExternalDir = true;
  }

  // Working directory tracked across commands: `cd sub && cat link/passwd` resolves `link/passwd`
  // from `sub` ONLY when the `cd` is on the unconditional top-level sequential / `&&` path and the
  // target is confirmed to be an existing directory. Any unsafe context (subshell, pipeline,
  // condition/loop branch, background, `||`), unresolvable target, or failed stat leaves cwd unknown
  // (fail-closed for later relative operands).
  let activeCwd: string | undefined = ctx.cwd;
  let activeCwdKnown = true;

  for (const cmd of parsed) {
    const name = canonicalizeCommandName(commandName(cmd.tokens));
    const prefix = commandPrefix(cmd.tokens);
    const normalized = prefix.join(" ");
    const isWriteCmd = isWriteOpCommand(name);
    const writeRedirection = (overrides.globalWriteRedirection ?? false) || (cmd.writeRedirection ?? false);
    const background = (overrides.globalBackground ?? false) || (cmd.background ?? false);
    const redirectionTargets = Array.from(
      new Set([...(overrides.globalReadTargets ?? []), ...(cmd.readRedirectionTargets ?? [])])
    );
    const cwdBefore = activeCwd;
    const cwdBeforeKnown = activeCwdKnown;

    const fileOps: FileOpAnalysis[] = [];
    const pushResolved = (opName: string, resolved: ResolvedCandidate): void => {
      if (resolved.unresolvable) {
        fileOps.push({ op: opName, arg: resolved.rawArg, resolvedPath: "", external: true, unresolvable: true });
        anyExternalDir = true;
        return;
      }
      fileOps.push({
        op: opName,
        arg: resolved.rawArg,
        resolvedPath: resolved.resolvedPath,
        external: resolved.external,
      });
      if (resolved.external) anyExternalDir = true;
    };

    let isReadOnly = false;
    if (name === "cd") {
      const cd = parseCdInvocation(cmd.tokens);
      const cwdUpdateSafe = cmd.cwdUpdateSafe === true;
      let cdReadOnly = true;
      let targetRaw: string | undefined;
      if (cd.kind === "unknown") {
        cdReadOnly = false;
        activeCwd = undefined;
        activeCwdKnown = false;
        anyExternalDir = true;
      } else if (cd.kind === "home") {
        targetRaw = "~";
        if (!ctx.home) {
          cdReadOnly = false;
          activeCwd = undefined;
          activeCwdKnown = false;
          anyExternalDir = true;
        }
      } else {
        targetRaw = cd.arg;
      }
      if (targetRaw !== undefined) {
        if (!cwdBeforeKnown || cwdBefore === undefined) {
          pushResolved(name, { unresolvable: true, rawArg: targetRaw });
          cdReadOnly = false;
          activeCwd = undefined;
          activeCwdKnown = false;
        } else {
          const resolved = await resolvePathArgument(targetRaw, ctx, cwdBefore, cwdBeforeKnown, realRoot, {
            allowGlob: false,
          });
          pushResolved(name, resolved);
          if (resolved.unresolvable) {
            cdReadOnly = false;
            activeCwd = undefined;
            activeCwdKnown = false;
          } else {
            const confirmedDirectory = await isConfirmedDirectory(ctx, resolved.resolvedPath);
            if (!confirmedDirectory) {
              // A failed/uncertain `cd` must not seed a tracked cwd: the shell stays where it was
              // (or the command fails), and a stat-less/dynamic target is not trusted.
              cdReadOnly = false;
              activeCwd = undefined;
              activeCwdKnown = false;
            } else if (!cwdUpdateSafe) {
              // Subshell / pipeline / conditional branch / background: do not let this cd affect
              // later commands; make subsequent relative resolution conservative.
              activeCwd = undefined;
              activeCwdKnown = false;
            } else {
              activeCwd = resolved.resolvedPath;
              activeCwdKnown = true;
            }
            if (resolved.external) cdReadOnly = false;
          }
        }
      }
      // Redirection targets attached to `cd` resolve in the pre-cd directory.
      const cdRedirects = redirectionTargets.filter((target) => target !== undefined);
      for (const target of cdRedirects) {
        const resolved = await resolvePathArgument(target, ctx, cwdBefore, cwdBeforeKnown, realRoot, {
          allowGlob: true,
        });
        pushResolved(name, resolved);
      }
      isReadOnly = !isWriteCmd && !writeRedirection && !background && cdReadOnly;
    } else {
      isReadOnly =
        !isWriteCmd && !writeRedirection && !background && isReadOnlyInvocation(normalized, prefix, cmd.tokens);
      const pathBearing = isPathBearingCommand(name);
      const candidates =
        pathBearing || redirectionTargets.length > 0
          ? Array.from(new Set([...(pathBearing ? pathArgs(cmd.tokens) : []), ...redirectionTargets]))
          : [];
      const resolved = await Promise.all(
        candidates.map((rawArg) =>
          resolvePathArgument(rawArg, ctx, activeCwd, activeCwdKnown, realRoot, { allowGlob: true })
        )
      );
      for (const op of resolved) pushResolved(name, op);
      // Without a usable realpath capability, or after a failed/unsafe cd, a path-bearing command
      // cannot be proven project-internal (even with no operands, e.g. `ls` reads cwd).
      if ((pathCapabilityUnavailable && (pathBearing || candidates.length > 0)) || (pathBearing && !activeCwdKnown)) {
        anyExternalDir = true;
        isReadOnly = false;
      }
    }

    if (isWriteCmd || writeRedirection) anyWriteOp = true;
    commands.push({ tokens: cmd.tokens, source: cmd.source, prefix, normalized, isReadOnly, fileOps });
  }

  // Tree-level write redirects still count when no command node exists (`> out.txt`).
  if ((overrides.globalWriteRedirection ?? false) || parsed.some((cmd) => cmd.writeRedirection === true)) {
    anyWriteOp = true;
  }
  // Standalone input redirects with no command node (`( < /etc/shadow )`) still read a file.
  if ((overrides.globalReadTargets?.length ?? 0) > 0 && parsed.length === 0) {
    for (const target of overrides.globalReadTargets ?? []) {
      const resolved = await resolvePathArgument(target, ctx, ctx.cwd, true, realRoot, { allowGlob: true });
      if (resolved.unresolvable || resolved.external) anyExternalDir = true;
    }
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
