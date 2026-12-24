/**
 * Command parser — parse shell command strings into an AST via tree-sitter.
 *
 * Uses the existing {@link TreeSitterManager} (web-tree-sitter WASM) with the
 * `bash` grammar, mirroring how opencode parses shell commands
 * (`tmp/sst-opencode/.../tool/shell.ts`). Managers are cached per owning
 * `ResolvedCoreEnv`, so two runtimes never share a grammar loader or workspace.
 *
 * Only the bash grammar ships today. PowerShell/cmd are recognised as distinct shells and
 * reported as unparsed rather than being fed to the bash grammar, which would mis-read them:
 * a Windows command that "parses" as bash produces wrong classification, and one that does
 * not parse used to produce an empty command list that silently denied subagents every
 * `run_command`. See `command-analyzer.ts` for the table-driven fallback.
 */

import { writeFileAtomic } from "../../../../../utils/atomic-write.js";
import { TreeSitterManager } from "../../../../tree-sitter/parser-manager.js";

import { collectCommandAstEffects, collectConsumedRedirectKeys, collectTreeRedirectEffects } from "./redirection.js";

import type { TreeRedirectEffects } from "./redirection.js";
import type { ResolvedCoreEnv } from "../../../../../env";
import type { TreeSitterEnv } from "../../../../tree-sitter/parser-manager.js";
import type { Node, Tree } from "web-tree-sitter";

// ============================================================================
// Shell kinds
// ============================================================================

/**
 * Shell family a command will run under.
 *
 * `unknown` is a real state, not a default to be guessed: when the host does not report its
 * shell, the analysis must stay conservative rather than assume bash.
 */
export type ShellKind = "bash" | "powershell" | "cmd" | "unknown";

/** Grammars this build can actually parse with. PowerShell/cmd are not included. */
const PARSABLE_SHELLS: ReadonlySet<ShellKind> = new Set<ShellKind>(["bash"]);

/** Whether a grammar is bundled for this shell kind. */
export function isShellParsable(kind: ShellKind): boolean {
  return PARSABLE_SHELLS.has(kind);
}

/**
 * Classify a shell path into a shell family.
 *
 * Matches on the executable name so the result does not depend on path separators or on
 * which absolute path the host resolved (`/bin/bash`, `C:\\Program Files\\Git\\bin\\bash.exe`,
 * and a bare `bash` must all classify identically).
 */
export function classifyShell(shell: string | undefined): ShellKind {
  if (!shell) return "unknown";
  const name = shell.toLowerCase().split(/[\\/]/).pop() ?? "";
  const bare = name.replace(/\.exe$/, "");
  if (["bash", "sh", "zsh", "dash", "ksh", "git-bash", "busybox"].includes(bare)) return "bash";
  if (["pwsh", "powershell"].includes(bare)) return "powershell";
  if (["cmd", "command"].includes(bare)) return "cmd";
  return "unknown";
}

/**
 * Resolve which shell a command will run under, from the host's own resolution.
 *
 * Platform alone is deliberately not used: a Windows host with Git Bash resolved genuinely
 * runs bash, so `win32` must not imply "no bash grammar". Returns `unknown` when the host
 * does not report a shell, which callers must treat conservatively.
 */
export async function resolveShellKind(env?: ResolvedCoreEnv): Promise<ShellKind> {
  if (!env?.getShellInfo) return "unknown";
  try {
    const info = await env.getShellInfo();
    return classifyShell(info.shell);
  } catch {
    return "unknown";
  }
}

// ============================================================================
// Parsed command shape
// ============================================================================

export interface ParsedCommand {
  /** Raw argument tokens (command name first), redirections/separators removed. */
  tokens: string[];
  /** The command's source text (falls back to the enclosing redirected_statement). */
  source: string;
  /** AST-derived write-redirection verdict (undefined for the grammar-less fallback). */
  writeRedirection?: boolean;
  /** AST-derived input-redirection file targets. */
  readRedirectionTargets?: string[];
  /** AST-derived background (`&`) verdict. */
  background?: boolean;
  /**
   * Whether a successful `cd` in this command can be trusted to change the working directory for
   * later commands in source order: it must run unconditionally in the current shell, on the
   * top-level sequential / `&&` path (not a subshell, pipeline, command substitution, background
   * job, condition/loop branch, or a conditional `&&` right-hand side that may be skipped).
   * Undefined for the grammar-less fallback, which stays conservative (never updates cwd).
   */
  cwdUpdateSafe?: boolean;
}

// ============================================================================
// Tree-sitter manager singleton
// ============================================================================

// Grammar loading is workspace-scoped, not agent-scoped. The cache is keyed by the env's `fs`
// object rather than `rootPath`: two runtimes can point at the same root through different
// transports (local vs remote, or two independent backends), and sharing the first one's
// `locateTreeSitterGrammar` made the second permanently fail to parse. The fs object is stable for
// the lifetime of one env and collected with it.
const managerPromises = new WeakMap<object, Promise<TreeSitterManager | null>>();

function createTreeSitterEnv(env: ResolvedCoreEnv): TreeSitterEnv {
  const path = env.path;
  return {
    readFile: (p) => env.fs.readFile(p),
    writeFile: (p, content) => writeFileAtomic(env.fs, p, content),
    readdir: async (p) => {
      const entries = await env.fs.readdir(p);
      return entries.map((e) => ({ name: e.name, isDirectory: e.type === "directory", isFile: e.type === "file" }));
    },
    stat: (p) => env.fs.stat(p),
    resolve: (...parts) => path.resolve(...parts),
    locateGrammar: (grammarFile) =>
      env.locateTreeSitterGrammar ? env.locateTreeSitterGrammar(grammarFile) : Promise.resolve(null),
  };
}

/**
 * Lazily create + initialize the shared command TreeSitterManager.
 *
 * The manager is created once and cached. Command parsing only uses
 * {@link TreeSitterManager.parseWithLanguage} with the explicit `bash`
 * language, so the file-path → language resolver is a no-op.
 */
async function getCommandTreeSitterManager(env: ResolvedCoreEnv): Promise<TreeSitterManager | null> {
  const key = env.fs as unknown as object;
  let managerPromise = managerPromises.get(key);
  if (!managerPromise) {
    managerPromise = (async () => {
      const manager = new TreeSitterManager(createTreeSitterEnv(env), () => undefined);
      await manager.init();
      return manager;
    })();
    managerPromises.set(key, managerPromise);
  }
  return managerPromise;
}

// ============================================================================
// Parsing
// ============================================================================

/**
 * Parse a shell command string into a tree-sitter AST, or null when
 * tree-sitter is unavailable or parsing fails. Callers treat null conservatively.
 *
 * Only call this for a bash shell — see {@link isShellParsable}. It is named `parseCommandTree`
 * rather than `parseBashCommandTree` for call-site stability, but the grammar is bash and a
 * non-bash command will either fail to parse or parse into misleading nodes.
 */
export async function parseCommandTree(command: string, env: ResolvedCoreEnv): Promise<Tree | null> {
  if (!command || !command.trim()) return null;
  try {
    const manager = await getCommandTreeSitterManager(env);
    if (!manager || !manager.available()) return null;
    return await manager.parseWithLanguage("command:bash", command, "bash");
  } catch {
    return null;
  }
}

// ============================================================================
// AST → command list
// ============================================================================

interface Part {
  type: string;
  text: string;
}

/** Collect meaningful argument tokens from a `command` node (opencode `parts`). */
function commandParts(node: Node): Part[] {
  const out: Part[] = [];
  for (let i = 0; i < node.childCount; i++) {
    const child = node.child(i);
    if (!child) continue;
    if (child.type === "command_elements") {
      for (let j = 0; j < child.childCount; j++) {
        const item = child.child(j);
        if (!item || item.type === "command_argument_sep" || item.type === "redirection") continue;
        out.push({ type: item.type, text: item.text });
      }
      continue;
    }
    if (
      child.type !== "command_name" &&
      child.type !== "command_name_expr" &&
      child.type !== "word" &&
      child.type !== "string" &&
      child.type !== "raw_string" &&
      child.type !== "concatenation"
    ) {
      continue;
    }
    out.push({ type: child.type, text: child.text });
  }
  return out;
}

/** Source text of a command node, including a wrapping redirected_statement. */
function commandSource(node: Node): string {
  const parent = node.parent;
  return (parent && parent.type === "redirected_statement" ? parent.text : node.text).trim();
}

function sameAstNode(a: Node, b: Node): boolean {
  return a.type === b.type && a.startIndex === b.startIndex && a.endIndex === b.endIndex;
}

function hasAnonymousChild(node: Node, type: string): boolean {
  for (let i = 0; i < node.childCount; i += 1) {
    const child = node.child(i);
    if (child && !child.isNamed && child.type === type) return true;
  }
  return false;
}

/**
 * Whether this command runs unconditionally in the current shell on the top-level sequential or
 * `&&` path. Only such a command may be trusted to update the tracked working directory on a
 * successful `cd`: a subshell/pipeline/command-substitution/background/if/loop `cd` does not affect
 * later commands (or may be skipped), and a `cd` under `||` or as a later `&&` operand is
 * conditional as well. Everything else fails closed to "cwd unknown".
 */
function isTopLevelSequentialCommand(node: Node): boolean {
  let child: Node = node;
  let parent = node.parent;
  while (parent) {
    if (parent.type === "program") {
      // `cd sub & cat` is a background job, not a sequential statement.
      if (hasAnonymousChild(parent, "&")) return false;
      return true;
    }
    if (parent.type === "list") {
      if (hasAnonymousChild(parent, "||") || hasAnonymousChild(parent, "&")) return false;
      const named: Node[] = [];
      for (let i = 0; i < parent.childCount; i += 1) {
        const item = parent.child(i);
        if (item?.isNamed) named.push(item);
      }
      // A `cd` on a conditional RHS (`a && cd sub`) may be skipped; only the first operand of an
      // all-`&&` list executes unconditionally.
      if (!named[0] || !sameAstNode(named[0], child)) return false;
      child = parent;
      parent = parent.parent;
      continue;
    }
    if (parent.type === "redirected_statement") {
      const body = parent.childForFieldName("body");
      if (!body || !sameAstNode(body, child)) return false;
      child = parent;
      parent = parent.parent;
      continue;
    }
    // Subshell, pipeline, command/process substitution, if/for/while/case/function/compound, etc.
    return false;
  }
  return false;
}

/** Parse a shell assignment key (`KEY=...` or `KEY+=...`). */
const ASSIGNMENT_KEY = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/;

/** Key names from every env `variable_assignment` node in a parsed bash tree. */
export function extractTreeEnvAssignmentKeys(tree: Tree): string[] {
  const keys = new Set<string>();
  for (const node of tree.rootNode.descendantsOfType("variable_assignment")) {
    if (!node) continue;
    // C-style `for ((i=0; ...))` / arithmetic expansions are control arithmetic, not env prefixes.
    let arithmetic = false;
    for (let parent = node.parent; parent && parent.type !== "command"; parent = parent.parent) {
      if (parent.type === "c_style_for_statement" || parent.type === "arithmetic_expansion") {
        arithmetic = true;
        break;
      }
    }
    if (arithmetic) continue;
    const match = ASSIGNMENT_KEY.exec(node.text);
    if (match?.[1]) keys.add(match[1]);
  }
  return [...keys];
}

export interface ParsedCommandTree {
  commands: ParsedCommand[];
  /** Redirects not attached to any command node (standalone/compound/substitution redirects). */
  treeRedirectEffects: TreeRedirectEffects;
}

/**
 * Extract the list of commands from a parsed tree, handling `;`, `&&`, `||`,
 * pipelines, and nested command nodes (subshells, loops). Mirrors opencode's
 * `commands()`/`parts()` traversal.
 *
 * Also scans the WHOLE tree for redirect nodes no command node consumed. `> out.txt; echo hi`,
 * `(> out.txt); echo hi`, condition/loop bodies and `$(>out.txt)` attach the redirect to a
 * program/subshell/compound/substitution node, so the per-command pass never saw the write.
 */
export function extractCommandTree(tree: Tree): ParsedCommandTree {
  const out: ParsedCommand[] = [];
  const consumedRedirects = new Set<string>();
  for (const raw of tree.rootNode.descendantsOfType("command")) {
    if (!raw) continue;
    const parts = commandParts(raw);
    if (parts.length === 0) continue;
    const effects = collectCommandAstEffects(raw);
    for (const key of collectConsumedRedirectKeys(raw)) consumedRedirects.add(key);
    out.push({
      tokens: parts.map((p) => p.text),
      source: commandSource(raw),
      writeRedirection: effects.writeRedirection,
      readRedirectionTargets: effects.readTargets,
      background: effects.background,
      cwdUpdateSafe: isTopLevelSequentialCommand(raw),
    });
  }
  return { commands: out, treeRedirectEffects: collectTreeRedirectEffects(tree, consumedRedirects) };
}
