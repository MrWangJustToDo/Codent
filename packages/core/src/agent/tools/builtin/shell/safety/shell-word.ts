/**
 * Shell word decoding shared by command-safety analysis.
 *
 * The analyzer judges *path values*, not source text: `"/etc"/passwd`, `'/etc'/passwd` and
 * `/et\c/passwd` all name `/etc/passwd`. Stripping only one outer quote pair turned the first two
 * into a relative-looking string (`/repo/"/etc"/passwd`) and auto-approved an external read.
 *
 * Every consumer therefore decodes a complete shell word: quote segments are removed and adjacent
 * segments concatenated, unquoted backslashes escape the next character, and inside double quotes
 * only `$`, `` ` ``, `"` and `\` (plus newline continuation) are escapable. Windows shells
 * (`cmd`/`powershell`, and drive/UNC words on any shell) use backslash as a path separator, so
 * backslashes stay literal there and balanced quotes are still stripped (an unbalanced quote is
 * incomplete). An unterminated quote is reported as incomplete rather than guessed at — callers
 * treat it as unresolvable (fail-closed).
 */

import type { ShellKind } from "./command-parser.js";

export interface ShellQuoteState {
  inSingle: boolean;
  inDouble: boolean;
}

export function createShellQuoteState(): ShellQuoteState {
  return { inSingle: false, inDouble: false };
}

/**
 * Length of a backslash escape starting at `index`, or 0 when the backslash is literal (inside
 * single quotes, or before a character double quotes do not treat as escapable).
 */
export function shellEscapeLength(text: string, index: number, state: ShellQuoteState): number {
  if (text[index] !== "\\" || state.inSingle) return 0;
  if (index + 1 >= text.length) return 0;
  if (state.inDouble) {
    const next = text[index + 1];
    return next === "$" || next === "`" || next === '"' || next === "\\" || next === "\n" ? 2 : 0;
  }
  return 2;
}

export interface DecodedShellWord {
  /** Decoded word when `complete` is true; the original text otherwise. */
  value: string;
  /** False for an unterminated quote or a trailing backslash. */
  complete: boolean;
}

export interface DecodeShellWordOptions {
  /** Target shell, when known. Windows shells keep `\` as a separator instead of a POSIX escape. */
  shellKind?: ShellKind;
}

/** Whether the shell uses Windows path rules (cmd.exe / PowerShell). */
export function isWindowsShellKind(shellKind: ShellKind | undefined): boolean {
  return shellKind === "cmd" || shellKind === "powershell";
}

/** Whether a shell word (possibly quoted) starts with a Windows drive or UNC path. */
function looksWindowsPathWord(text: string): boolean {
  const start = text[0] === '"' || text[0] === "'" ? 1 : 0;
  const rest = text.slice(start);
  return /^[A-Za-z]:[\\/]/.test(rest) || rest.startsWith("\\\\");
}

/** Decode one complete shell word (quotes removed, escapes resolved, adjacent segments joined). */
export function decodeShellWord(text: string, options: DecodeShellWordOptions = {}): DecodedShellWord {
  // Windows shells use backslash as a separator, not as the POSIX escape (cmd.exe/PowerShell do
  // not treat `\` as the POSIX escape). Preserve backslashes while still stripping balanced quote
  // segments, and report an unbalanced quote as incomplete (fail-closed) instead of echoing the
  // raw text as a complete word. Drive/UNC words keep the same handling on every shell kind.
  if (looksWindowsPathWord(text) || isWindowsShellKind(options.shellKind)) {
    let value = "";
    let quote: '"' | "'" | null = null;
    for (let i = 0; i < text.length; i += 1) {
      const char = text[i]!;
      if (quote) {
        if (char === quote) quote = null;
        else value += char;
        continue;
      }
      if (char === '"' || char === "'") {
        quote = char;
        continue;
      }
      value += char;
    }
    return quote ? { value: text, complete: false } : { value, complete: true };
  }
  let value = "";
  const state = createShellQuoteState();
  let i = 0;
  while (i < text.length) {
    const char = text[i]!;
    const escape = shellEscapeLength(text, i, state);
    if (escape > 0) {
      const next = text[i + 1]!;
      if (state.inDouble) {
        // Only `$`, `` ` ``, `"`, `\` and newline are escapable inside double quotes.
        if (next === "\n") {
          i += 2;
          continue;
        }
        value += next;
      } else if (next === "\n") {
        i += 2;
        continue;
      } else {
        value += next;
      }
      i += 2;
      continue;
    }
    if (char === "\\") {
      if (state.inSingle) {
        value += char;
        i += 1;
        continue;
      }
      // A trailing backslash (outside single quotes) is an incomplete word; inside double quotes a
      // backslash before a non-escapable character stays literal.
      if (i + 1 >= text.length) return { value: text, complete: false };
      value += char;
      i += 1;
      continue;
    }
    if (state.inSingle) {
      if (char === "'") {
        state.inSingle = false;
      } else {
        value += char;
      }
      i += 1;
      continue;
    }
    if (state.inDouble) {
      if (char === '"') {
        state.inDouble = false;
      } else {
        value += char;
      }
      i += 1;
      continue;
    }
    if (char === "'") {
      state.inSingle = true;
      i += 1;
      continue;
    }
    if (char === '"') {
      state.inDouble = true;
      i += 1;
      continue;
    }
    value += char;
    i += 1;
  }
  if (state.inSingle || state.inDouble) return { value: text, complete: false };
  return { value, complete: true };
}
