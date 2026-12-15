/**
 * Redirection analysis for the command-safety report.
 *
 * A shell command's risk is not only in its name: `cat < /etc/passwd` reads a file the token view
 * never shows, and `cmd > out.txt` writes one the token view also drops. Both ends of the analysis
 * are here, next to the benign-redirection table they share — one module per concern, so the
 * analyzer's classification loop stays readable and the "read" and "write" questions cannot drift.
 */

import { createShellQuoteState, decodeShellWord, shellEscapeLength } from "./shell-word.js";

import type { ShellKind } from "./command-parser.js";
import type { Node, Tree } from "web-tree-sitter";

/**
 * Output redirections that cannot create, truncate, or modify a file — so they are not writes.
 *
 * - `2>&1` / `1>&2` / `>&2` — duplicate a descriptor onto another *descriptor*.
 * - `>/dev/null` / `2>/dev/null` — the null device discards the stream.
 *
 * Everything else containing `>` keeps the conservative write verdict. A `>` inside a quoted
 * argument (`grep ">" file`) is not shell syntax and is still counted as one; the whole-string
 * scan cannot tell, and the asymmetry is deliberate — a false positive costs one approval
 * prompt, while a false negative would auto-approve a real write.
 *
 * Only these two forms qualify: a redirection to a *named* target is exactly how a shell
 * creates or truncates a file, so it must keep asking. `2>&1` was the single most common cause
 * of spurious prompts in real plan/debug sessions (`cmd 2>&1 | tail`), i.e. shell noise that
 * every command carries and none of it writes.
 */
// `&>word` is `>word 2>&1` — a named file, NOT a descriptor duplication (`cmd &>2` creates a file
// named "2"). Only a null-device target is benign there. Every branch is anchored at the end of the
// TARGET so a prefix match (`2>&1file`, `>/dev/null.txt`) is still a write: the old pattern matched
// `2>&1` inside `2>&1file` and stripped the redirect operator, hiding a real file write.
const NULL_DEVICE_SOURCE = String.raw`\/dev\/null|\/dev\/zero|NUL|nul`;
const REDIRECT_END = String.raw`(?=$|[\s;&|)<>])`;
export const BENIGN_REDIRECTION = new RegExp(
  [
    // Descriptor duplication / close: `2>&1`, `1>&2`, `>&-`, `2>&-`.
    String.raw`(?:[0-9]+)?>&(?:[0-9]+|-)${REDIRECT_END}`,
    // Any output redirect to a null device: `> /dev/null`, `2>/dev/null`, `>>/dev/null`, `&>/dev/null`.
    String.raw`(?:[0-9]*>&|[0-9]*>>?|[0-9]*>\||&>>?)\s*(?:${NULL_DEVICE_SOURCE})${REDIRECT_END}`,
  ].join("|"),
  "g"
);

/** Devices that discard a stream, so opening one is not reading project data. */
const NULL_DEVICES = new Set(["/dev/null", "/dev/zero", "NUL", "nul"]);

/**
 * Whether a command string redirects to a file (a write).
 *
 * `>>>` is not a redirection (it is not shell syntax); everything else containing `>` is
 * treated as one. Input redirection (`<`) is not a write. Known-benign output redirections
 * ({@link BENIGN_REDIRECTION}) are removed before the scan.
 *
 * Only consulted when the *per-command* source is unavailable — see
 * {@link hasWriteRedirectionAcrossCommands} for why a whole-string scan is wrong.
 */
function hasWriteRedirection(source: string): boolean {
  return />/.test(source.replace(BENIGN_REDIRECTION, " ").replace(/<<<?/g, ""));
}

/**
 * Operands of input redirections (`cmd < file`, `cmd 0< file`, `cmd</etc/passwd`).
 *
 * `<` is not a write, so {@link hasWriteRedirection} deliberately ignores it — but it names a file
 * the command READS, and dropping it left `cat < /etc/passwd` with the tokens `["cat"]` and no path
 * at all: read-only, project-internal, auto-approved. (The same held for the no-space spelling
 * `cat</etc/passwd`, which a regex keyed on a whitespace boundary missed.)
 *
 * This is a small scanner rather than a regex because quotes matter in both directions: a `<`
 * inside `grep "a < /etc/x"` is literal text, while the operand itself may be quoted
 * (`cat < "/etc/passwd"`). Heredocs / here-strings, descriptor duplications (`<&2`) and process
 * substitution (`<(...)`, whose inner command is analyzed on its own) name no file and are
 * skipped. A heredoc *body* is not skipped (the delimiter grammar is per-command); a `<` inside it
 * is treated conservatively as a redirection, which can only ask more often.
 */
export function readRedirectionTargets(source: string, shellKind?: ShellKind): string[] {
  const out: string[] = [];
  const state = createShellQuoteState();
  let i = 0;

  while (i < source.length) {
    const ch = source[i]!;
    const escape = shellEscapeLength(source, i, state);
    if (escape > 0) {
      i += escape;
      continue;
    }
    if (state.inSingle) {
      if (ch === "'") state.inSingle = false;
      i += 1;
      continue;
    }
    if (state.inDouble) {
      if (ch === '"') state.inDouble = false;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (ch === '"') state.inDouble = true;
      else state.inSingle = true;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch !== "<") {
      i += 1;
      continue;
    }

    const next = source[i + 1];
    // `<<`, `<<<`, `<&` and `<(` are not input files.
    if (next === "<") {
      i += source[i + 2] === "<" ? 3 : 2;
      continue;
    }
    if (next === "&" || next === "(") {
      i += 1;
      continue;
    }

    let j = i + 1;
    while (j < source.length && /\s/.test(source[j]!)) j += 1;

    // Read a COMPLETE shell word: quoted/unquoted segments concatenate (`"/etc"/passwd`) and
    // backslash escapes are honoured. Stopping at the first quote lost the `/passwd` tail.
    const start = j;
    const wordState = createShellQuoteState();
    while (j < source.length) {
      const c = source[j]!;
      const wordEscape = shellEscapeLength(source, j, wordState);
      if (wordEscape > 0) {
        j += wordEscape;
        continue;
      }
      if (wordState.inSingle) {
        if (c === "'") wordState.inSingle = false;
        j += 1;
        continue;
      }
      if (wordState.inDouble) {
        if (c === '"') wordState.inDouble = false;
        j += 1;
        continue;
      }
      if (c === "'") {
        wordState.inSingle = true;
        j += 1;
        continue;
      }
      if (c === '"') {
        wordState.inDouble = true;
        j += 1;
        continue;
      }
      if (/[\s;|&()<>]/.test(c)) break;
      j += 1;
    }
    const raw = source.slice(start, j);
    if (raw) {
      const decoded = decodeShellWord(raw, { shellKind });
      // Null devices name no file; an incomplete word is kept so the analyzer fails closed.
      if (!decoded.complete || !NULL_DEVICES.has(decoded.value)) out.push(raw);
    }
    i = j;
  }

  return out;
}

/**
 * Whether any command inside a compound string writes via redirection.
 *
 * Split from {@link hasWriteRedirection} because the tokenizer strips a redirection's
 * *operator* before the analyzer sees a command: it deliberately drops `> out.txt` (the AST
 * path skips those nodes too), so `cmd.source` no longer contains the `>`.
 *
 * The fallback therefore has to look for redirection somewhere else, and an earlier version
 * looked at the whole original string — which is wrong whenever the shells being classified
 * assign a different meaning to `>`:
 *
 * - PowerShell comparison operators: `if ($a -gt $b)`, and `->` in an argument
 * - cmd.exe: `>` is the redirection, but the surrounding syntax differs enough that a global
 *   scan cannot attribute it to a command
 *
 * Attributing the redirection to the specific segment it appears in keeps the result tied to a
 * real shell operator. A segment whose redirection cannot be parsed this way still ends up
 * `not read-only`, so the conservative outcome is preserved.
 *
 * Only `>` counts. `|` is a separator (the tokenizer splits on it), and treating other
 * operators as writes would misclassify read-only commands on the shells this fallback exists
 * for.
 */
export function hasWriteRedirectionAcrossCommands(command: string): boolean {
  // Strip benign redirections BEFORE splitting on `&` / `|`: the separators cut `2>&1` into
  // `2>` and `1`, and the orphaned `>` then reads as a write in an otherwise read-only line.
  return command
    .replace(BENIGN_REDIRECTION, " ")
    .split(/&&|\|\||[;|\n]|&/)
    .some((segment) => hasWriteRedirection(segment));
}

// ============================================================================
// AST redirection / background effects (bash tree-sitter)
// ============================================================================

export interface CommandAstEffects {
  /** Any output/read-write redirection that creates/truncates/writes a file. */
  writeRedirection: boolean;
  /** Input-redirection file targets (`< file`), excluding null devices and fd duplications. */
  readTargets: string[];
  /** The command is inside a background (`&`) statement. */
  background: boolean;
}

function isSameNode(a: Node, b: Node): boolean {
  return a.type === b.type && a.startIndex === b.startIndex && a.endIndex === b.endIndex;
}

function childNodes(node: Node): Node[] {
  const out: Node[] = [];
  for (let i = 0; i < node.childCount; i += 1) {
    const child = node.child(i);
    if (child) out.push(child);
  }
  return out;
}

function redirectOperator(node: Node): string {
  let text = node.text.trim();
  const descriptor = node.childForFieldName("descriptor");
  if (descriptor && text.startsWith(descriptor.text)) {
    text = text.slice(descriptor.text.length).trimStart();
  }
  const match = /^(?:&>>|&>|>>|>\||>&-|>&|<&|<>|<<-|<<<|<<|>|<)/.exec(text);
  return match?.[0] ?? "";
}

/** Stable identity for one redirect node across the per-command and whole-tree scans. */
function redirectKey(node: Node): string {
  return `${node.type}:${node.startIndex}:${node.endIndex}`;
}

function collectRedirectNodes(command: Node): Node[] {
  const out: Node[] = [];
  const seen = new Set<number>();
  const add = (node: Node): void => {
    if (seen.has(node.startIndex)) return;
    seen.add(node.startIndex);
    out.push(node);
  };

  for (const child of childNodes(command)) {
    if (child.type.endsWith("_redirect")) add(child);
  }

  // A `redirected_statement` wraps a body (command / compound / subshell) plus one or more
  // redirects. Every command inside that body inherits them; commands inside a command/process
  // substitution do NOT inherit an outer redirect (their stdout goes to the substitution pipe).
  let branch: Node = command;
  let parent = command.parent;
  while (parent) {
    if (parent.type === "redirected_statement") {
      const body = parent.childForFieldName("body");
      if (body && isSameNode(body, branch)) {
        for (const child of childNodes(parent)) {
          if (child.type.endsWith("_redirect")) add(child);
        }
      }
    }
    if (parent.type === "command_substitution" || parent.type === "process_substitution") break;
    branch = parent;
    parent = parent.parent;
  }
  return out;
}

function isBackgroundNode(command: Node): boolean {
  let parent = command.parent;
  while (parent) {
    for (const child of childNodes(parent)) {
      if (!child.isNamed && child.type === "&") return true;
    }
    parent = parent.parent;
  }
  return false;
}

interface RedirectAccumulator {
  writeRedirection: boolean;
  readTargets: string[];
}

/**
 * Apply one redirect node's effect. Shared by the per-command pass and the whole-tree pass so a
 * redirect detached from any command (`> out.txt; echo hi`, `$(>out.txt)`) follows the same rules.
 */
function applyRedirectNode(redirect: Node, acc: RedirectAccumulator): void {
  if (redirect.type === "heredoc_redirect" || redirect.type === "herestring_redirect") return;
  if (redirect.type !== "file_redirect") {
    // Unknown redirect node shape: fail closed on the write axis.
    acc.writeRedirection = true;
    return;
  }
  const op = redirectOperator(redirect);
  const destinationNode = redirect.childForFieldName("destination");
  const rawDestination = destinationNode?.text;
  const decoded = rawDestination !== undefined ? decodeShellWord(rawDestination) : undefined;
  const destination = decoded?.complete ? decoded.value : undefined;
  if (op === "<") {
    if (rawDestination !== undefined && rawDestination !== "") {
      if (!decoded?.complete || (destination !== undefined && destination !== "" && !NULL_DEVICES.has(destination))) {
        acc.readTargets.push(rawDestination);
      }
    }
    return;
  }
  if (op === "<&" || op === "<<<" || op === "<<-" || op === "<<") return;
  if (op === ">&-") return;
  if (op === ">&") {
    // `2>&1` / `1>&2` / `>&-` duplicate/close descriptors; `>&file` redirects to a file.
    const isDescriptor = destination !== undefined && (destination === "-" || /^\d+$/.test(destination));
    if (!decoded?.complete || (!isDescriptor && (destination === undefined || !NULL_DEVICES.has(destination)))) {
      acc.writeRedirection = true;
    }
    return;
  }
  if (op === ">" || op === ">>" || op === ">|" || op === "&>" || op === "&>>") {
    if (!decoded?.complete || destination === undefined || !NULL_DEVICES.has(destination)) {
      acc.writeRedirection = true;
    }
    return;
  }
  if (op === "<>") {
    acc.writeRedirection = true;
    return;
  }
  // Unrecognised operator inside a redirect (or grammar ERROR like `<>` before it is recognised):
  // conservative write verdict.
  if (redirect.text.includes(">") || op === "") acc.writeRedirection = true;
}

/**
 * Collect redirection and background effects for one `command` AST node.
 *
 * Replaces the old whole-string `>`/`&` regex scans on the bash path: quotes and heredoc bodies are
 * syntax nodes (never mistaken for operators), `2>&1` is a descriptor duplication, `&>file` is a
 * write, and `&` is the anonymous background token rather than a substring of `>&`.
 */
export function collectCommandAstEffects(command: Node): CommandAstEffects {
  const acc: RedirectAccumulator = { writeRedirection: false, readTargets: [] };
  for (const redirect of collectRedirectNodes(command)) applyRedirectNode(redirect, acc);
  return { ...acc, background: isBackgroundNode(command) };
}

/**
 * Keys of every redirect node a `command` node consumed (including inherited redirected_statement
 * redirects). The whole-tree scan subtracts these so a redirect is counted once, by its owner.
 */
export function collectConsumedRedirectKeys(command: Node): string[] {
  return collectRedirectNodes(command).map(redirectKey);
}

/**
 * Redirect effects for redirect nodes NOT attached to any command node.
 *
 * `> out.txt; echo hi`, `(> out.txt); echo hi`, `if ...; then > out.txt; fi` and `echo $(>out.txt)`
 * are redirect nodes owned by a program/subshell/compound/substitution, not by a `command` node.
 * The per-command pass never saw them, so `anyWriteOp` stayed false and the line auto-approved.
 */
export function collectTreeRedirectEffects(tree: Tree, consumed: ReadonlySet<string>): TreeRedirectEffects {
  const acc: RedirectAccumulator = { writeRedirection: false, readTargets: [] };
  const visit = (node: Node): void => {
    if (node.type.endsWith("_redirect") && !consumed.has(redirectKey(node))) {
      applyRedirectNode(node, acc);
    }
    // Always descend, even into a consumed redirect or a heredoc/here-string node. The redirect
    // operator itself was already accounted for above, but its body/destination can still contain
    // nested substitutions whose OWN redirects (`<<< "$(echo hi; > /etc/passwd)"`, `> "$(> out)"`)
    // must be seen by the whole-tree pass.
    for (const child of childNodes(node)) visit(child);
  };
  visit(tree.rootNode);
  return { writeRedirection: acc.writeRedirection, readTargets: acc.readTargets };
}

export interface TreeRedirectEffects {
  writeRedirection: boolean;
  readTargets: string[];
}
