/**
 * Running one hook command, and turning its result into a verdict or a note.
 *
 * Split from `extension.ts` because the two halves answer different questions: that file decides
 * WHICH hooks exist and which interceptor each becomes, this one decides how a command is invoked,
 * how its failure is classified, and what text it is allowed to contribute. The seam is also the
 * testable one — `validate:hooks-config` injects `runCommand` and never spawns a shell.
 */

import { errorMessage } from "../../utils/errors.js";

import { buildHookEnv, buildHookPayload, serializeHookPayload } from "./payload.js";
import { hookTimeoutMs } from "./types.js";

import type { HookEventContext, HookRunResult, ResolvedHook } from "./payload.js";
import type { CoreEnv, CoreEnvPath } from "../../env";
import type { CommandResult } from "../../env/types.js";
import type { ExtensionContext } from "../extension/types.js";

/** Payload file directory, under the (gitignored, safe-to-delete) agent cache root. */
export const HOOK_PAYLOAD_DIR = ".agents/cache/hooks";

export interface HookRunDeps {
  env: CoreEnv;
  path: CoreEnvPath;
  cwd: string;
  runCommand: (
    command: string,
    options: { cwd: string; env: Record<string, string>; timeout: number }
  ) => Promise<CommandResult>;
  logger: ExtensionContext["logger"];
}

/**
 * Run one hook.
 *
 * The payload reaches the command twice (variable + file) and its full text never rides in the
 * command string: an edit's arguments can contain arbitrary quotes, and a synthesized command line
 * would turn that into shell injection through the user's own config.
 */
export async function executeHook(
  deps: HookRunDeps & { hook: ResolvedHook; context: HookEventContext }
): Promise<HookRunResult> {
  const { hook, context, env, path, cwd, runCommand, logger } = deps;
  const payload = buildHookPayload(context);
  const payloadDir = path.join(env.rootPath, HOOK_PAYLOAD_DIR);
  const payloadPath = path.join(
    payloadDir,
    `${Date.now()}-${hook.index}-${Math.random().toString(36).slice(2, 8)}.json`
  );

  let wrote = false;
  try {
    await env.fs.mkdir(payloadDir);
    await env.fs.writeFile(payloadPath, `${JSON.stringify(payload, null, 2)}\n`);
    wrote = true;
  } catch (error) {
    // Non-fatal: `CODENT_HOOK_PAYLOAD` still carries the (clamped) payload.
    logger.debug(`hooks: could not write payload file (${errorMessage(error)})`);
  }

  const timeout = hookTimeoutMs(hook.entry);
  const hookEnv = {
    ...(hook.entry.env ?? {}),
    ...buildHookEnv(context, wrote ? payloadPath : ""),
    CODENT_HOOK_PAYLOAD: serializeHookPayload(payload),
  };

  try {
    const result = await runCommand(hook.entry.command, { cwd, env: hookEnv, timeout });
    return {
      hook,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: false,
      durationMs: result.durationMs,
    };
  } catch (error) {
    return { hook, exitCode: -1, stdout: "", stderr: errorMessage(error), timedOut: isTimeout(error), durationMs: 0 };
  } finally {
    if (wrote) {
      await env.fs.remove(payloadPath).catch(() => {
        // A leftover file under `.agents/cache/` is harmless; failing the hook over it is not.
      });
    }
  }
}

function isTimeout(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "timeout";
}

/** The verdict a gate produced, as text for the model/host. */
export function gateReason(result: HookRunResult): string {
  const text = (result.stderr.trim() || result.stdout.trim()).slice(0, 2_000);
  if (result.timedOut)
    return `Blocked by hook (timed out after ${hookTimeoutMs(result.hook.entry)}ms): ${result.hook.entry.command}`;
  if (text.length > 0) return text;
  return `Blocked by hook: ${result.hook.entry.command}`;
}

/** `tool:before` — the only point that can refuse a call. */
export function logFailure(logger: ExtensionContext["logger"], result: HookRunResult): void {
  if (result.timedOut) {
    logger.warn(`hooks: ${result.hook.entry.command} timed out`);
    return;
  }
  if (result.exitCode !== 0) {
    const text = result.stderr.trim() || result.stdout.trim();
    logger.warn(`hooks: ${result.hook.entry.command} exited ${result.exitCode}${text ? `: ${text}` : ""}`);
  }
}
