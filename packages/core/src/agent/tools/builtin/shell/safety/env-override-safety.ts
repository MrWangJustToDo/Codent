/**
 * Env-override safety for `run_command`.
 *
 * `run_command` accepts a model-supplied `env` map and the host merges it over `process.env`
 * (`native-run.ts`). The command analyzer only ever sees the command *text*, so
 * `{ command: "ls", env: { PATH: "/tmp/evil" } }` was classified read-only and auto-approved:
 * the text said `ls`, the process that ran was the caller's binary. The same shape walked
 * straight through the read-only whitelist a subagent runs under, where there is no approval UI.
 *
 * ## Why the rule is "any override", not a key list
 *
 * The first version of this guard enumerated dangerous keys (`PATH`, `LD_PRELOAD`, `BASH_ENV`, …).
 * That is a deny-list, so it fails open: any key nobody thought of is silently auto-approved, and
 * the class is open-ended (`LD`, `CC`, `RUSTC_WRAPPER`, `JAVA_TOOL_OPTIONS`, `LESSOPEN`,
 * `OPENSSL_CONF`, `SSH_ASKPASS`, `DOTNET_STARTUP_HOOKS`, `PATHEXT`, … — each new toolchain can add
 * one). The command table already states the rule this violated: a name-only guard is only safe
 * when the name is read-only under *every* argument list.
 *
 * So the verdict depends on nothing but "is there an override at all":
 *
 * - root agent → `ask`. The user sees the exact keys in the approval prompt.
 * - subagent → `deny`. It has no approval UI; the same override spelled inline
 *   (`PATH=/tmp/evil ls`) is also rejected by the command analyzer, which extracts inline
 *   assignment prefixes and feeds them through this same rule.
 *
 * That is nearly free in practice: across 70 recorded sessions, 2 of 16,297 `run_command` calls
 * used `env` at all. And it makes coverage a non-question — a missing hint can only make the
 * message less specific, never the verdict less safe.
 */

import { tokenizeCommandString } from "./command-tokenizer.js";

/**
 * Keys worth *naming* in the message because they are the classic execution selectors.
 *
 * **Not the gate.** The decision is "any override asks"; this list only sharpens the wording, so
 * an incomplete entry costs a vaguer sentence, never a missed approval. Do not add logic that
 * depends on membership here.
 */
const EXECUTION_SELECTING_ENV_HINTS: ReadonlySet<string> = new Set([
  "path",
  "ld",
  "ld_preload",
  "ld_library_path",
  "dyld_insert_libraries",
  "bash_env",
  "env",
  "node_options",
  "pythonpath",
  "perl5opt",
  "rubyopt",
  "java_tool_options",
  "_java_options",
  "maven_opts",
  "rustc_wrapper",
  "lessopen",
  "openssl_conf",
  "ssh_askpass",
  "pager",
  "editor",
  "git_config_global",
  "git_exec_path",
  "home",
]);

/** Prefix families the hints recognize (`LD_*`, `DYLD_*`, exported bash functions). */
const EXECUTION_SELECTING_ENV_PREFIXES: readonly string[] = ["ld_", "dyld_", "bash_func_"];

/** The override keys, as the caller spelled them (empty array when there is no override). */
export function envOverrideKeys(env: Record<string, string> | undefined): string[] {
  return env ? Object.keys(env) : [];
}

const SHELL_WRAPPERS = new Set(["!", "{", "}", "then", "do", "else", "elif", "fi", "done", "esac"]);
const COMMAND_WRAPPERS = new Set(["time", "command", "exec", "nohup"]);
const ENV_OPTIONS_WITH_VALUE = new Set(["-u", "-C", "-a", "--unset", "--chdir", "--argv0"]);
const DECLARATION_COMMANDS = new Set(["export", "declare", "local", "readonly", "typeset"]);
const SHELL_NAMES = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

function commandWord(token: string): string {
  return (
    token
      .split("/")
      .pop()
      ?.replace(/\.exe$/i, "")
      .toLowerCase() ?? ""
  );
}

function assignmentKey(token: string): string | undefined {
  // Shell block/negation punctuation can be glued to the first word (`(PATH=...`, `!PATH=...`).
  // Strip only ONE wrapper char so C-style arithmetic `((i=0` is not mistaken for an assignment.
  const candidate = token.replace(/^[!({]/, "");
  const match = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/.exec(candidate);
  return match?.[1];
}

/** Assignments attached to one tokenizer segment (a simple command or wrapper). */
function collectSegmentAssignments(tokens: string[], keys: string[]): void {
  let index = 0;
  const collectLeadingAssignments = (): void => {
    while (index < tokens.length) {
      const key = assignmentKey(tokens[index]!);
      if (!key) break;
      keys.push(key);
      index += 1;
    }
  };

  while (index < tokens.length) {
    const token = tokens[index]!;
    const rawLowered = token.toLowerCase();
    if (SHELL_WRAPPERS.has(rawLowered)) {
      index += 1;
      continue;
    }
    const stripped = token.replace(/^[!({]/, "");
    const lowered = stripped.toLowerCase();
    const word = commandWord(stripped);

    if (COMMAND_WRAPPERS.has(word)) {
      // Wrappers may carry options before the command (`time -p VAR=x ls`, `command -p ...`).
      index += 1;
      while (index < tokens.length) {
        const option = tokens[index]!;
        if (option === "--") {
          index += 1;
          break;
        }
        if (!option.startsWith("-") || option === "-") break;
        index += 1;
        // `exec -a NAME cmd` takes a separate argument; skip it.
        if (word === "exec" && (option === "-a" || option === "-c") && index < tokens.length) index += 1;
      }
      continue;
    }
    if (
      lowered === "if" ||
      lowered === "while" ||
      lowered === "until" ||
      lowered === "for" ||
      lowered === "case" ||
      lowered === "select"
    ) {
      index += 1;
      continue;
    }
    if (word === "env") {
      index += 1;
      while (index < tokens.length) {
        const option = tokens[index]!;
        if (option === "--") {
          index += 1;
          continue;
        }
        if (option === "-S" || option === "--split-string") {
          const payload = tokens[index + 1];
          if (payload) keys.push(...inlineEnvAssignmentKeys(payload));
          return;
        }
        if (option.startsWith("-S") && option.length > 2) {
          keys.push(...inlineEnvAssignmentKeys(option.slice(2)));
          return;
        }
        if (option.startsWith("--split-string=")) {
          keys.push(...inlineEnvAssignmentKeys(option.slice("--split-string=".length)));
          return;
        }
        if (option.startsWith("-") && option !== "-") {
          index += 1;
          if (ENV_OPTIONS_WITH_VALUE.has(option)) index += 1;
          // Attached short-option values (-uFOO, -C/tmp, -aARG) consume no next token.
          continue;
        }
        const key = assignmentKey(option);
        if (!key) break;
        keys.push(key);
        index += 1;
      }
      // `env ... command ...` may wrap a shell (`env bash -c '...'`) or another env; keep parsing
      // the remaining command tokens instead of stopping at env's own arguments.
      continue;
    }
    if (DECLARATION_COMMANDS.has(lowered)) {
      index += 1;
      while (index < tokens.length) {
        const item = tokens[index]!;
        if (item.startsWith("-")) {
          index += 1;
          continue;
        }
        const key = assignmentKey(item);
        if (!key) break;
        keys.push(key);
        index += 1;
      }
      return;
    }
    if (SHELL_NAMES.has(word)) {
      // Scan options only until the first positional argument (a script path); a `-c` after it is
      // an argument to the script, not a command string. Combined short flags (`-lc`, `-ec`) carry
      // `c` too.
      let cursor = index + 1;
      let payload: string | undefined;
      while (cursor < tokens.length) {
        const option = tokens[cursor]!;
        if (option === "--") break;
        if (option.startsWith("-") && option.length > 1) {
          if (/^-[A-Za-z]+$/.test(option) && option.slice(1).includes("c")) {
            payload = tokens[cursor + 1];
            break;
          }
          cursor += option === "-o" || option === "-O" ? 2 : 1;
          continue;
        }
        break;
      }
      if (payload) keys.push(...inlineEnvAssignmentKeys(payload));
      return;
    }
    if (assignmentKey(token)) {
      collectLeadingAssignments();
      continue;
    }
    return;
  }
}

/**
 * Keys assigned inline as command prefixes (`PATH=/tmp/evil ls`).
 *
 * The parser drops `variable_assignment` nodes because they are not command arguments, so the
 * text view alone classified the command as plain `ls` and auto-approved it. These assignments
 * select the program that executes just like the `env` tool parameter; the caller feeds the keys
 * through the same "any override asks/denies" rule.
 *
 * Composites are handled as well as plain prefixes: shell block wrappers/keywords (`then`, `do`,
 * `{`, `!`, `time`), `env VAR=… cmd`, `export/declare VAR=…`, and `bash -c '…'` payloads.
 */
export function inlineEnvAssignmentKeys(command: string): string[] {
  const keys: string[] = [];
  for (const tokens of tokenizeCommandString(command)) {
    collectSegmentAssignments(tokens, keys);
  }
  return keys;
}

/** The subset worth naming in the message (message quality only — never a verdict). */
export function executionSelectingEnvKeys(keys: string[]): string[] {
  return keys.filter((key) => {
    const normalized = key.toLowerCase();
    return (
      EXECUTION_SELECTING_ENV_HINTS.has(normalized) ||
      EXECUTION_SELECTING_ENV_PREFIXES.some((prefix) => normalized.startsWith(prefix))
    );
  });
}

/** Approval reason for the root agent (`ask`): the user is about to approve more than the text. */
export function envOverrideApprovalReason(keys: string[]): string {
  const selecting = executionSelectingEnvKeys(keys);
  const detail = selecting.length > 0 ? ` (${selecting.join(", ")} can select a different program)` : "";
  return (
    `Env override ${keys.join(", ")} requires approval${detail}: an env override changes the command ` +
    "environment, so the command name alone does not prove what runs."
  );
}

/** Subagents have no approval UI, so the same override is a denial with a model-actionable reason. */
export function subagentEnvOverrideMessage(keys: string[]): string {
  return (
    `A subagent cannot set env overrides (${keys.join(", ")}): the command text would not describe ` +
    "what runs. Remove the override or ask the main agent to run it."
  );
}
