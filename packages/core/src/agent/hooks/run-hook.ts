/**
 * Running one hook command, and turning its result into a verdict or a note.
 *
 * Split from `extension.ts` because the two halves answer different questions: that file decides
 * WHICH hooks exist and which interceptor each becomes, this one decides how a command is invoked,
 * how its failure is classified, and what text it is allowed to contribute. The seam is also the
 * testable one — `validate:hooks-config` injects `runCommand` and never spawns a shell.
 */

import { resolveCoreEnv } from "../../env";
import { isAbortError } from "../../runtime-types/abort.js";
import { writeFileAtomic } from "../../utils/atomic-write.js";
import { errorMessage } from "../../utils/errors.js";
import { generateShortId } from "../../utils/generate-id.js";
import { HOOK_PAYLOAD_CACHE_DIR } from "../../utils/workspace-paths.js";
import { sweepWorkspaceCache } from "../tools/shared/cache/workspace-cache.js";

import { abortedHookResult, buildHookEnv, buildHookPayload, serializeHookPayload } from "./payload.js";
import { hookTimeoutMs } from "./types.js";

import type { HookEventContext, HookRunResult, ResolvedHook } from "./payload.js";
import type { CoreEnv, CoreEnvPath } from "../../env";
import type { CommandResult } from "../../env/types.js";
import type { ExtensionContext } from "../extension/types.js";

export interface HookRunDeps {
  env: CoreEnv;
  path: CoreEnvPath;
  cwd: string;
  runCommand: (
    command: string,
    options: { cwd: string; env: Record<string, string>; timeout: number; signal?: AbortSignal }
  ) => Promise<CommandResult>;
  /**
   * The activation's abort signal.
   *
   * Teardown aborts it so a hook still running when the extension is disabled/ destroyed stops
   * with the rest of the agent, instead of outliving the log sink its continuation would write to.
   */
  signal?: AbortSignal;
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
  const { hook, context, env, path, cwd, runCommand, signal, logger } = deps;
  if (signal?.aborted) return abortedHookResult(hook);
  const payload = buildHookPayload(context);
  const payloadDir = path.join(env.rootPath, HOOK_PAYLOAD_CACHE_DIR);
  const payloadPath = path.join(payloadDir, `${Date.now()}-${hook.index}-${generateShortId()}.json`);

  let wrote = false;
  try {
    await env.fs.mkdir(payloadDir);
    await writeFileAtomic(env.fs, payloadPath, `${JSON.stringify(payload, null, 2)}\n`);
    wrote = true;
    // The sweep is once per workspace root per process (guarded), so this is a single `readdir`
    // for the whole run — and it is the ONLY trigger this cache has. Without it the orphan left by
    // a crash (the `finally` never ran) had a retention row but nothing that would ever apply it.
    // `resolveCoreEnv` is cheap and pure (it fills the documented defaults: `path`, `cwd`,
    // byteLength…) — the sweep walks `fs.readdir` on the workspace, which needs that shape.
    void sweepWorkspaceCache(resolveCoreEnv(env), "hookPayload").catch(() => undefined);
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
    // Aborted while the payload file was being written: the command never started, so return the
    // aborted result and let `finally` clean the payload up.
    if (signal?.aborted) return abortedHookResult(hook);
    const result = await runCommand(hook.entry.command, {
      cwd,
      env: hookEnv,
      timeout,
      ...(signal ? { signal } : {}),
    });
    // A host may resolve (rather than reject) an abort-shaped command result when the signal fired.
    // Classify it as aborted so `/hooks` stats and the gate/observer consumers agree with the
    // rejected-abort path; a real non-abort result still records normally.
    if (signal?.aborted && isAbortError({ message: result.stderr })) return abortedHookResult(hook);
    return {
      hook,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: false,
      durationMs: result.durationMs,
    };
  } catch (error) {
    // A command cancelled by deactivation/teardown is an abort, not a hook failure. Require the
    // error itself to be abort-shaped: teardown may abort in the same tick a REAL failure rejects,
    // and the signal flag alone would swallow that failure (no logFailure / stats row).
    if (signal?.aborted && isAbortError(error)) return abortedHookResult(hook);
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
  if (result.aborted) return;
  if (result.timedOut) {
    logger.warn(`hooks: ${result.hook.entry.command} timed out`);
    return;
  }
  if (result.exitCode !== 0) {
    const text = result.stderr.trim() || result.stdout.trim();
    logger.warn(`hooks: ${result.hook.entry.command} exited ${result.exitCode}${text ? `: ${text}` : ""}`);
  }
}
