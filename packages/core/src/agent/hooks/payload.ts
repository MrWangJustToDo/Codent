/**
 * Turning a lifecycle event into something a shell command can read.
 *
 * Pure on purpose: every decision a hook can disagree with (does this entry apply? what exact bytes
 * does the command see? how much of its output reaches the model?) is answered here, so
 * `validate:hooks-config` can assert the contract without spawning a process or standing up a run.
 *
 * The payload is delivered two ways, and the split is not redundancy:
 *
 * - `CODENT_HOOK_PAYLOAD` — an environment variable, because it is the only channel that works the
 *   same in bash, zsh, PowerShell and across the remote-env boundary with no quoting scheme of our
 *   own. Clamped: tool results can be enormous, and an oversized variable is an OS error rather than
 *   a truncation.
 * - `CODENT_HOOK_PAYLOAD_FILE` — the full payload on disk, for a hook that needs everything.
 *
 * Stdin is deliberately NOT part of the contract yet: `CoreEnv.runCommand` takes a command string
 * with no stdin handle, so "pipe the JSON in" would mean synthesizing shell syntax per platform
 * (`exec 0<file` vs `Get-Content |`). That belongs with the Claude-Code compatibility layer, not in
 * the core contract.
 */

import { truncateToUtf8Bytes } from "../../utils/bytes.js";
import { extractToolCommand, extractToolPath } from "../../utils/parse-tool-arguments.js";
import { toPosixPath } from "../../utils/posix-path.js";
import { truncateText } from "../../utils/text-truncation.js";

import { HOOK_PAYLOAD_MAX_BYTES } from "./types.js";

import type { HookEntry, HookEvent } from "./types.js";
import type { CoreEnvPath } from "../../env";

/** Output kept per hook result. Long enough for a formatter/lint summary, short enough for a tool result. */
const HOOK_OUTPUT_MAX_CHARS = 2_000;

/** One configured entry, with its matchers compiled once at load time. */
export interface ResolvedHook {
  entry: HookEntry;
  /** Where it came from, for the log line and the problem report. */
  source: string;
  /** Position in the resolved list — the dispatch order, so two entries never race. */
  index: number;
  tools: readonly string[] | undefined;
  pathRegex: RegExp | undefined;
  commandRegex: RegExp | undefined;
}

/** The call a tool-scoped hook is being matched against. */
export interface HookMatchInput {
  toolName: string;
  args: unknown;
  rootPath: string;
  path: CoreEnvPath;
}

/**
 * Strip the workspace root off a tool path so `paths` patterns are portable.
 *
 * A pattern written as `^src/` must not depend on where the workspace lives, and an absolute path
 * from a remote host must not leak into the match. A path that does not resolve under the root keeps
 * its posix form rather than being dropped: a hook that names `~/.codent` explicitly should still
 * match what the tool was asked to touch.
 */
export function workspaceRelativePath(path: CoreEnvPath, rootPath: string, target: string): string {
  const root = toPosixPath(path.normalize(rootPath)).replace(/\/+$/, "");
  const absolute = toPosixPath(path.resolve(rootPath, target));
  if (absolute === root) return ".";
  if (absolute.startsWith(`${root}/`)) return absolute.slice(root.length + 1);
  return toPosixPath(target);
}

/** Tool-name matching: exact, or a trailing `*` as a prefix. */
export function matchesToolPattern(pattern: string, toolName: string): boolean {
  if (pattern.endsWith("*")) return toolName.startsWith(pattern.slice(0, -1));
  return pattern === toolName;
}

/**
 * Does this entry apply to this call?
 *
 * All present filters must agree (AND). `tools` absent means every tool; `paths` / `commands` absent
 * means the field is not consulted — which is why they are separate fields rather than one `match`:
 * a single pattern tested against "whatever the tool had" also matched `read_file`'s `path`, and a
 * formatter ran on files nobody edited.
 */
export function hookApplies(hook: ResolvedHook, input: HookMatchInput): boolean {
  if (hook.tools && !hook.tools.some((pattern) => matchesToolPattern(pattern, input.toolName))) return false;
  if (hook.pathRegex) {
    const path = extractToolPath(input.args);
    if (path === undefined) return false;
    if (!hook.pathRegex.test(workspaceRelativePath(input.path, input.rootPath, path))) return false;
  }
  if (hook.commandRegex) {
    const command = extractToolCommand(input.args);
    if (command === undefined) return false;
    if (!hook.commandRegex.test(command)) return false;
  }
  return true;
}

/** Everything the extension knows when a hook point fires. */
export interface HookEventContext {
  event: HookEvent;
  cwd: string;
  agentId?: string;
  sessionId?: string;
  toolName?: string;
  args?: unknown;
  result?: unknown;
  error?: string;
  prompt?: string;
  /** `compact:before` — the compaction kind the source event named. */
  kind?: string;
  /** `agent:stop` / `subagent:stop` — the turn's verdict. */
  outcome?: string;
  /** Why the turn stopped, when the run recorded a cause. */
  cause?: string;
  /** Set when the event came from a child agent (up-flowed scope). */
  parentId?: string;
}

/** The JSON body. Kept small and stable — hook scripts pattern-match it with `jq`. */
export function buildHookPayload(context: HookEventContext): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    event: context.event,
    cwd: context.cwd,
  };
  if (context.agentId) payload.agentId = context.agentId;
  if (context.sessionId) payload.sessionId = context.sessionId;
  if (context.toolName) {
    payload.tool = {
      name: context.toolName,
      ...(context.args === undefined ? {} : { args: context.args }),
      ...(context.result === undefined ? {} : { result: context.result }),
      ...(context.error === undefined ? {} : { error: context.error }),
    };
  }
  if (context.prompt !== undefined) payload.prompt = context.prompt;
  if (context.kind !== undefined) payload.kind = context.kind;
  if (context.outcome !== undefined) payload.outcome = context.outcome;
  if (context.cause !== undefined) payload.cause = context.cause;
  if (context.parentId !== undefined) payload.parentId = context.parentId;
  return payload;
}

/**
 * The environment a hook command runs with.
 *
 * Built on the payload rather than duplicating it: every JSON field a script wants is also a
 * `CODENT_*` variable, because `jq` is not on every machine and `$CODENT_FILE` is what a formatter
 * command actually interpolates.
 */
export function buildHookEnv(context: HookEventContext, payloadPath: string): Record<string, string> {
  const env: Record<string, string> = {
    CODENT_HOOK_EVENT: context.event,
    CODENT_CWD: context.cwd,
    CODENT_HOOK_PAYLOAD_FILE: payloadPath,
  };
  if (context.agentId) env.CODENT_AGENT_ID = context.agentId;
  if (context.sessionId) env.CODENT_SESSION_ID = context.sessionId;
  if (context.toolName) env.CODENT_TOOL_NAME = context.toolName;
  const path = extractToolPath(context.args);
  if (path !== undefined) env.CODENT_FILE = path;
  const command = extractToolCommand(context.args);
  if (command !== undefined) env.CODENT_COMMAND = command;
  return env;
}

/** The compact one-line payload for `CODENT_HOOK_PAYLOAD`, clamped to an env-var-safe size. */
export function serializeHookPayload(payload: Record<string, unknown>): string {
  let text: string;
  try {
    text = JSON.stringify(payload);
  } catch {
    // A payload with a cycle (or a BigInt) must not crash the turn: the hook simply sees less.
    text = JSON.stringify({ event: payload.event, cwd: payload.cwd, unserializable: true });
  }
  const cut = truncateToUtf8Bytes(text, HOOK_PAYLOAD_MAX_BYTES);
  return cut.truncated ? `${cut.text}…` : cut.text;
}

/** One executed hook, as far as the feedback path cares. */
export interface HookRunResult {
  hook: ResolvedHook;
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Wall time of the command, for `/hooks`' average. 0 when it never started. */
  durationMs: number;
  /** The activation was aborted (disabled/destroyed) before or during the run; not a real verdict. */
  aborted?: boolean;
}

/** Neutral result for a hook that never produced a verdict because its activation was aborted. */
export function abortedHookResult(hook: ResolvedHook): HookRunResult {
  return { hook, exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0, aborted: true };
}

/**
 * The note appended to a tool result for the model.
 *
 * Only a failure or real output earns text: a formatter that rewrote a file silently must not add a
 * line to every edit, or the note becomes noise the model learns to skip.
 */
export function formatHookNote(results: readonly HookRunResult[]): string | undefined {
  const lines: string[] = [];
  for (const result of results) {
    const stdout = result.stdout.trim();
    const stderr = result.stderr.trim();
    if (stdout.length === 0 && stderr.length === 0 && result.exitCode === 0 && !result.timedOut) continue;
    const label = result.timedOut ? `timed out` : `exit ${result.exitCode}`;
    lines.push(`<hook event="${result.hook.entry.event}" ${label}>`);
    if (stdout.length > 0) lines.push(`stdout: ${truncateText(stdout, HOOK_OUTPUT_MAX_CHARS, { marker: "…" })}`);
    if (stderr.length > 0) lines.push(`stderr: ${truncateText(stderr, HOOK_OUTPUT_MAX_CHARS, { marker: "…" })}`);
    lines.push("</hook>");
  }
  return lines.length === 0 ? undefined : lines.join("\n");
}

/** The field a tool-output decorator appends to the model-facing result. */
export const HOOK_NOTE_FIELD = "_hookNotes";
