/**
 * `codent acp` — serve the agent over the Agent Client Protocol on stdio.
 *
 * Intercepted before the TUI boots (ACP is a headless protocol: stdout must
 * carry only JSON-RPC frames). Bootstraps a local host + model provider exactly
 * like the CLI's local mode, then hands stdio to the ACP agent.
 */

import type { AcpModelOverride } from "@codent/acp";

/**
 * How long a shutdown waits for the sessions to settle before leaving anyway.
 *
 * The same deadline `codent-acp`'s own stdio entry uses: a session wedged on a remote save must not
 * turn the client's kill into a hang, and whatever the deadline cuts short is bounded by the session
 * lock's TTL.
 */
const SHUTDOWN_DRAIN_MS = 2_000;

export async function runAcpCommand(
  model?: AcpModelOverride,
  options: {
    clientEnv?: boolean;
    version?: string;
    sandbox?: "local" | "native";
    systemPrompt?: string;
    maxIterations?: number;
    maxConcurrentTasks?: number;
    extensionDirs?: string[];
    mcpConfigPath?: string;
  } = {}
): Promise<never> {
  const { bootstrapAcpAgent, runAcpAgentStdio } = await import("@codent/acp");
  // Everything `AcpAgentDefaults` can carry is forwarded. The remaining `codent` flags
  // (`--resume` / `--continue`) are protocol-driven in ACP: the client chooses the session.
  const bootOptions = {
    ...(model ? { model } : {}),
    ...(options.clientEnv ? { clientEnv: true } : {}),
    ...(options.version ? { version: options.version } : {}),
    ...(options.sandbox ? { sandbox: options.sandbox } : {}),
    ...(options.systemPrompt ? { systemPrompt: options.systemPrompt } : {}),
    ...(options.maxIterations !== undefined ? { maxIterations: options.maxIterations } : {}),
    ...(options.maxConcurrentTasks !== undefined ? { maxConcurrentTasks: options.maxConcurrentTasks } : {}),
    ...(options.extensionDirs?.length ? { extensionDirs: options.extensionDirs } : {}),
    ...(options.mcpConfigPath ? { mcpConfigPath: options.mcpConfigPath } : {}),
  };
  const acpOptions = await bootstrapAcpAgent(bootOptions);
  const { connection, drain } = runAcpAgentStdio(acpOptions);

  // The sessions own their disk lock (and their extensions / per-session env); `connection.close()`
  // only ends the transport, so exiting here left `<id>.session.lock` behind with a fresh heartbeat
  // and made the next `codent --resume` refuse that session until the lock TTL expired.
  const settle = (): Promise<void> =>
    Promise.race([
      drain().catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_DRAIN_MS).unref?.()),
    ]);
  // A signal, stdin EOF, EPIPE and the normal end all converge here: exactly one of them owns the exit.
  let leaving = false;
  let shuttingDown = false;
  const leave = (): void => {
    if (leaving) return;
    leaving = true;
    process.exit(0);
  };
  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      connection.close();
    } catch {
      // ignore
    }
    void settle().then(leave);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);

  await connection.closed.catch(() => undefined);
  await settle();
  return process.exit(0);
}

/** True when argv selects the ACP subcommand. */
export function isAcpRequested(argv: string[]): boolean {
  const first = argv[0];
  return first === "acp" || first === "--acp";
}
