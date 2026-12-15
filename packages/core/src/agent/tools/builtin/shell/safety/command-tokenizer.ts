/**
 * Tokenizer for command strings when no grammar is available.
 *
 * The grammar path (`command-parser.ts` → tree-sitter bash) gives a real AST. When the target
 * shell has no bundled grammar — PowerShell and cmd.exe today — there is nothing to parse
 * with, so the analyzer needs a token view that is good enough to name the commands in a
 * pipeline or chain.
 *
 * Splits on the separators that introduce a *new* command (`;`, `&&`, `||`, `|`, newline) and
 * on command substitution (`$(...)`, backticks), and otherwise does simple quote-aware word
 * splitting. It makes no attempt to interpret the rest of shell syntax, because anything it
 * cannot understand must end up classified as unknown → not read-only → the conservative
 * approval outcome.
 *
 * SECURITY NOTE — why command substitution is split.
 *
 * An earlier version of this file argued that under-splitting is safe "because a missed command
 * means the report has fewer known commands, and read-only is granted only when *every*
 * command is read-only." That reasoning is wrong, and it hid a real fail-open: as long as the
 * one command the tokenizer *did* see was read-only, the gate opened — the missed command was
 * not a missing vote against, it was simply absent from the vote.
 *
 * Concretely, `echo "$(rm -rf /repo/src)"` tokenized to a single command `echo`, `echo` is
 * read-only, and the whole string was granted read-only status. The substitution's `rm` was
 * never classified, so nothing could deny it. That is the opposite of fail-safe, and it
 * mattered most on exactly the platforms this module exists for (no bash grammar → fallback).
 *
 * Missing a command is therefore the *dangerous* direction, not a safe one. Over-splitting
 * remains harmless: extra tokens are unrecognised names that simply are not read-only.
 *
 * Substitution is honoured only where a shell would honour it: inside single quotes it is
 * literal text, so it is not executed and not split.
 *
 * PROCESS SUBSTITUTION (`<(…)`, `>(…)`, and zsh's `=(…)`) is the same hazard with a different
 * prefix, and it used to be the *worse* case: `<(…)` has no `$` or backtick, so the old extractor
 * left it alone, the redirection branch then consumed the whole `<( … )` as a redirection target,
 * and only the outer `cat` was ever classified. `cat <(rm -rf src)` reported `readOnly: true` and
 * was auto-approved on exactly the hosts this fallback serves (no grammar → remote env / Windows).
 * The body is a command that really runs, so it is split out like `$(…)`.
 *
 * Each command also carries the connecting operator that preceded it (start / `;` / newline /
 * `&&` / `||` / `|` / `&`), so the analyzer can tell an unconditional command from a conditional
 * right-hand side. Only a command in an unconditional position may update the tracked `cwd`.
 */

import { createShellQuoteState, decodeShellWord, shellEscapeLength } from "./shell-word.js";

import type { ShellKind } from "./command-parser.js";

/** Separators that begin a new command within a compound command string. */
const COMMAND_SEPARATORS = [";", "&&", "||", "|", "\n", "&"];

/** The operator (or start of input) that introduces a command. */
export type CommandConnector = "start" | ";" | "\n" | "&&" | "||" | "|" | "&";

/** One tokenized command plus the connector context that introduced it. */
export interface TokenizedCommand {
  tokens: string[];
  connector: CommandConnector;
  /** True when this command came from a command/process substitution body. */
  substitution: boolean;
}

export interface TokenizeOptions {
  /** Target shell. cmd.exe does not support `#` comments, and Windows shells keep `\` literal. */
  shellKind?: ShellKind;
}

/**
 * Stands in for a substitution's output in the outer token stream.
 *
 * The real value cannot be known without running it, and it only ever occupies an argument
 * position in the outer command, so a placeholder is enough to keep the token positions
 * intact. It is deliberately not a name any read-only table matches.
 */
const SUBSTITUTION_PLACEHOLDER = "__substitution__";

/** Bound on substitution nesting, so a pathological input cannot recurse without limit. */
const MAX_SUBSTITUTION_DEPTH = 8;

/** Only shells with `#` comments may treat a word-start `#` as comment-to-end-of-line. cmd does not. */
function commentsEnabled(options: TokenizeOptions): boolean {
  return options.shellKind !== "cmd";
}

/**
 * Split a command string into per-command token arrays.
 *
 * Quote-aware: separators inside single or double quotes are literal. Quotes are stripped from
 * the resulting tokens so `commandName` sees `git`, not `'git'`.
 *
 * Commands inside a command substitution are emitted as their own entries, because they really
 * do execute — see the security note above.
 */
export function tokenizeCommandString(command: string, options: TokenizeOptions = {}): string[][] {
  return tokenizeCommandEntries(command, options).map((entry) => entry.tokens);
}

/**
 * Like {@link tokenizeCommandString}, but keeps each command's leading connector and whether it
 * came from a substitution body, so the analyzer can compute per-command `cwdUpdateSafe`.
 */
export function tokenizeCommandEntries(command: string, options: TokenizeOptions = {}): TokenizedCommand[] {
  const commands: TokenizedCommand[] = [];
  collectCommands(command, commands, 0, options, false);
  return commands;
}

/** Tokenize `command`, then recurse into each command substitution's body. */
function collectCommands(
  command: string,
  out: TokenizedCommand[],
  depth: number,
  options: TokenizeOptions,
  fromSubstitution: boolean
): void {
  if (depth > MAX_SUBSTITUTION_DEPTH) {
    // Too deeply nested to reason about. Emit the raw text as one unrecognised command, which
    // is not read-only — never grant on a structure this module cannot follow.
    out.push({ tokens: [command], connector: "start", substitution: fromSubstitution });
    return;
  }

  const { flattened, substitutions } = extractSubstitutions(command, commentsEnabled(options));

  // The outer command goes first so a denial message names what the user actually typed.
  out.push(...splitTopLevelCommands(flattened, options, fromSubstitution));

  for (const body of substitutions) {
    collectCommands(body, out, depth + 1, options, true);
  }
}

/**
 * Whether a command string contains a command substitution.
 *
 * Covers `$(…)`, backticks and process substitution (`<(…)` / `>(…)` / `=(…)`) — all of them
 * run a command that the outer token stream does not name. Used by the analyzer as a trust
 * guard: a substitution body is a command that really executes, so a parse that did not surface
 * it says nothing about the whole string. Exposed so the fallback and the AST path cannot
 * disagree about what counts as a substitution.
 */
export function hasCommandSubstitution(command: string, options: TokenizeOptions = {}): boolean {
  return extractSubstitutions(command, commentsEnabled(options)).substitutions.length > 0;
}

/** Marker emitted for an unbalanced substitution so the report can never auto-approve it. */
const UNTERMINATED_SUBSTITUTION = "__unterminated_substitution__";

/**
 * Replace every command substitution with a placeholder, returning the bodies separately.
 *
 * Recognises `$(...)` (with balanced nested parens), `` `...` ``, and process substitution
 * (`<(…)` / `>(…)` / `=(…)`). A `$((...))` arithmetic expansion is *not* a command substitution
 * and is left as ordinary text. Substitutions inside single quotes are literal to a shell, so
 * they are left untouched.
 *
 * Unquoted `#` at the start of a shell word opens a comment to end of line; parens/quotes inside a
 * comment are inert. Dropping the comment text here keeps a `# )` from closing a `$(` early and
 * swallowing a real command on the next line. cmd.exe has no `#` comment, so there `#` is kept as
 * an ordinary character and the following command stays in the classified stream.
 */
function extractSubstitutions(command: string, comments: boolean): { flattened: string; substitutions: string[] } {
  const substitutions: string[] = [];
  let flattened = "";
  const state = createShellQuoteState();
  let atWordStart = true;

  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]!;
    const escape = shellEscapeLength(command, i, state);
    if (escape > 0) {
      const end = i + escape;
      flattened += command.slice(i, end);
      if (command[end - 1] !== "\n") atWordStart = false;
      i = end - 1;
      continue;
    }

    if (state.inSingle) {
      if (char === "'") state.inSingle = false;
      flattened += char;
      continue;
    }

    if (char === "'" && !state.inDouble) {
      state.inSingle = true;
      atWordStart = false;
      flattened += char;
      continue;
    }

    if (char === '"') {
      state.inDouble = !state.inDouble;
      atWordStart = false;
      flattened += char;
      continue;
    }

    if (comments && !state.inDouble && atWordStart && char === "#") {
      // Comment to end of line; leave the newline for the tokenizer as a command separator.
      while (i + 1 < command.length && command[i + 1] !== "\n") i += 1;
      continue;
    }

    // Arithmetic expansion `$((...))`, not a command substitution.
    if (char === "$" && command[i + 1] === "(" && command[i + 2] === "(") {
      flattened += char;
      atWordStart = false;
      continue;
    }

    // Process substitution: `<(…)` / `>(…)` (bash/ksh), `=(…)` (zsh). The body is a command
    // that really executes, so it is classified like `$(…)` rather than treated as text.
    // Unlike `$(…)`, process substitution is literal inside double quotes, so it is only
    // recognised outside them.
    if (!state.inDouble && (char === "<" || char === ">" || char === "=") && command[i + 1] === "(") {
      const end = findMatchingParen(command, i + 1, comments);
      if (end !== -1) {
        substitutions.push(command.slice(i + 2, end));
        flattened += SUBSTITUTION_PLACEHOLDER;
        i = end;
        atWordStart = false;
        continue;
      }
      // Unbalanced: everything after it may be the body. Classify the remainder as its own
      // command and force a non-read-only marker so no part can be granted read-only status.
      substitutions.push(command.slice(i + 2), UNTERMINATED_SUBSTITUTION);
      flattened += SUBSTITUTION_PLACEHOLDER;
      break;
    }

    if (char === "$" && command[i + 1] === "(") {
      const end = findMatchingParen(command, i + 1, comments);
      if (end !== -1) {
        substitutions.push(command.slice(i + 2, end));
        flattened += SUBSTITUTION_PLACEHOLDER;
        i = end;
        atWordStart = false;
        continue;
      }
      // Unbalanced: fail closed by classifying the remainder as a substitution body rather than
      // leaving it as inert text on a read-only outer command.
      substitutions.push(command.slice(i + 2), UNTERMINATED_SUBSTITUTION);
      flattened += SUBSTITUTION_PLACEHOLDER;
      break;
    }

    if (char === "`") {
      const end = findClosingBacktick(command, i + 1, comments);
      if (end !== -1) {
        substitutions.push(command.slice(i + 1, end));
        flattened += SUBSTITUTION_PLACEHOLDER;
        i = end;
        atWordStart = false;
        continue;
      }
      substitutions.push(command.slice(i + 1), UNTERMINATED_SUBSTITUTION);
      flattened += SUBSTITUTION_PLACEHOLDER;
      break;
    }

    flattened += char;
    if (state.inDouble) {
      atWordStart = false;
    } else {
      atWordStart =
        /\s/.test(char) ||
        char === ";" ||
        char === "&" ||
        char === "|" ||
        char === "(" ||
        char === ")" ||
        char === "<" ||
        char === ">";
    }
  }

  return { flattened, substitutions };
}

/**
 * Index of the `)` matching the `(` at `openIndex`, or -1. Ignores quoted/escaped parens and
 * unquoted comments (`#` at a word start to end of line): a `)` inside a comment must not close
 * the substitution early and leave the following command outside the classified body.
 */
function findMatchingParen(command: string, openIndex: number, comments: boolean): number {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  let atWordStart = true;

  for (let i = openIndex; i < command.length; i += 1) {
    const char = command[i]!;

    if (char === "\\" && quote !== "'") {
      if (quote === null && command[i + 1] !== "\n") atWordStart = false;
      i += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (comments && char === "#" && atWordStart) {
      while (i + 1 < command.length && command[i + 1] !== "\n") i += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      atWordStart = false;
      continue;
    }
    if (char === "(") {
      depth += 1;
      atWordStart = true;
      continue;
    }
    if (char === ")") {
      depth -= 1;
      if (depth === 0) return i;
      atWordStart = true;
      continue;
    }
    atWordStart = /\s/.test(char) || char === ";" || char === "&" || char === "|" || char === "<" || char === ">";
  }

  return -1;
}

/** Index of the backtick closing the one at `startIndex`, or -1. An escaped backtick is literal. */
function findClosingBacktick(command: string, startIndex: number, comments: boolean): number {
  let quote: '"' | "'" | null = null;
  let atWordStart = true;
  for (let i = startIndex; i < command.length; i += 1) {
    const char = command[i]!;
    if (char === "\\" && quote !== "'") {
      if (quote === null && command[i + 1] !== "\n") atWordStart = false;
      i += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (comments && char === "#" && atWordStart) {
      while (i + 1 < command.length && command[i + 1] !== "\n") i += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      atWordStart = false;
      continue;
    }
    if (char === "`") return i;
    atWordStart = /\s/.test(char) || char === ";" || char === "&" || char === "|" || char === "<" || char === ">";
  }
  return -1;
}

/** The original quote-aware split: separators, redirection stripping, whitespace. */
function splitTopLevelCommands(
  command: string,
  options: TokenizeOptions,
  fromSubstitution: boolean
): TokenizedCommand[] {
  const comments = commentsEnabled(options);
  const commands: TokenizedCommand[] = [];
  let current: string[] = [];
  let token = "";
  const state = createShellQuoteState();
  let atWordStart = true;
  let pendingConnector: CommandConnector = "start";

  const flushToken = () => {
    if (token.length > 0) {
      const decoded = decodeShellWord(token, { shellKind: options.shellKind });
      let value = decoded.complete ? decoded.value : token;
      // Keep the original quoting/escaping when braces are present so the analyzer can still tell
      // literal quoted/escaped braces from unquoted brace expansion (decodeShellWord alone drops
      // that distinction).
      if (/[{}]/.test(token) && /['"\\]/.test(token)) value = token;
      current.push(value);
      token = "";
    }
  };

  const flushCommand = () => {
    flushToken();
    if (current.length > 0) {
      commands.push({ tokens: current, connector: pendingConnector, substitution: fromSubstitution });
    }
    current = [];
  };

  const consumeSeparator = (connector: CommandConnector) => {
    const hadCommand = current.length > 0 || token.length > 0;
    flushCommand();
    // A newline right after `&&` / `||` / `|` / `&` continues the same conditional list; keep the
    // conditional connector so the command on the next line is not mistaken for unconditional.
    if (connector === "\n" && !hadCommand && isConditionalConnector(pendingConnector)) {
      return;
    }
    pendingConnector = connector;
  };

  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]!;

    // Shared quote/escape state machine: a quote escaped by a preceding backslash never opens a
    // quoted region, so `echo \" ; rm -rf x` still splits at the semicolon.
    const escape = shellEscapeLength(command, i, state);
    if (escape > 0) {
      token += command.slice(i, i + escape);
      if (command[i + escape - 1] !== "\n") atWordStart = false;
      i += escape - 1;
      continue;
    }

    if (state.inSingle) {
      token += char;
      if (char === "'") state.inSingle = false;
      continue;
    }
    if (state.inDouble) {
      token += char;
      if (char === '"') state.inDouble = false;
      continue;
    }

    if (char === '"' || char === "'") {
      if (char === '"') state.inDouble = true;
      else state.inSingle = true;
      atWordStart = false;
      token += char;
      continue;
    }

    // Unquoted `#` at a word start begins a comment to end of line; punctuation inside it is inert.
    // cmd.exe has no `#` comments: the character stays in the token so any command after it is
    // still split out and classified.
    if (comments && atWordStart && char === "#") {
      while (i + 1 < command.length && command[i + 1] !== "\n") i += 1;
      continue;
    }

    // Two-character separators first so `&&` is not read as two `&`.
    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      consumeSeparator(two);
      atWordStart = true;
      i += 1;
      continue;
    }

    if (COMMAND_SEPARATORS.includes(char)) {
      consumeSeparator(char as CommandConnector);
      atWordStart = true;
      continue;
    }

    // Redirections are dropped, matching the AST path (`commandParts` skips them). Both the
    // operator and its target must go, or `> out.txt` would leave `out.txt` as a command
    // token, and a file-descriptor prefix (`2>` in `2>&1`) must not survive either.
    if (char === ">" || char === "<") {
      // A pending all-digits token is a file descriptor, not an argument.
      if (/^\d+$/.test(token)) token = "";
      else flushToken();

      i += 1;
      if (command[i] === ">" || command[i] === "<") i += 1; // `>>`, `<<`
      if (command[i] === "&") i += 1; // `>&`, `<&`
      while (i < command.length && /\s/.test(command[i]!)) i += 1;
      // Consume the target word, honouring quotes/escapes so a separator inside a quoted target
      // does not split the command.
      const targetState = createShellQuoteState();
      while (i < command.length) {
        const c = command[i]!;
        const targetEscape = shellEscapeLength(command, i, targetState);
        if (targetEscape > 0) {
          i += targetEscape - 1;
          i += 1;
          continue;
        }
        if (targetState.inSingle) {
          if (c === "'") targetState.inSingle = false;
          i += 1;
          continue;
        }
        if (targetState.inDouble) {
          if (c === '"') targetState.inDouble = false;
          i += 1;
          continue;
        }
        if (c === "'") {
          targetState.inSingle = true;
          i += 1;
          continue;
        }
        if (c === '"') {
          targetState.inDouble = true;
          i += 1;
          continue;
        }
        if (/\s/.test(c) || COMMAND_SEPARATORS.includes(c)) break;
        i += 1;
      }
      i -= 1; // the for-loop increment moves past what we consumed
      atWordStart = true;
      continue;
    }

    if (/\s/.test(char)) {
      flushToken();
      atWordStart = true;
      continue;
    }

    token += char;
    atWordStart = false;
  }

  flushToken();
  if (current.length > 0) {
    commands.push({ tokens: current, connector: pendingConnector, substitution: fromSubstitution });
  }
  if (state.inSingle || state.inDouble) {
    // An unterminated quote swallowed the rest of the line; never let the partial outer command
    // pass as read-only. The marker is an unrecognised command name.
    commands.push({ tokens: ["__unterminated_quote__"], connector: pendingConnector, substitution: fromSubstitution });
  }
  return commands;
}

function isConditionalConnector(connector: CommandConnector): boolean {
  return connector === "&&" || connector === "||" || connector === "|" || connector === "&";
}
