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
  const acpOptionsPromise = bootstrapAcpAgent(bootOptions);
  // Both are assigned once after bootstrap, but the declaration must precede the signal handlers
  // that read them; `prefer-const` cannot express that "declare early, assign later" shape.
  /* eslint-disable prefer-const */
  let connection: { close(): void; closed: Promise<void> } | undefined;
  let drainFn: (() => Promise<void>) | undefined;
  /* eslint-enable prefer-const */

  // The sessions own their disk lock (and their extensions / per-session env); `connection.close()`
  // only ends the transport, so exiting here left `<id>.session.lock` behind with a fresh heartbeat
  // and made the next `codent --resume` refuse that session until the lock TTL expired.
  const settle = (): Promise<void> => {
    if (!drainFn) return Promise.resolve();
    return Promise.race([
      drainFn().catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_DRAIN_MS).unref?.()),
    ]);
  };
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
    // A client can leave during bootstrap, before `runAcpAgentStdio` exists. No session/lock has
    // been created yet, so there is nothing to drain — exit cleanly instead of dying to SIGTERM.
    if (!connection) {
      process.exit(0);
      return;
    }
    try {
      connection.close();
    } catch {
      // ignore
    }
    void settle().then(leave);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  const acpOptions = await acpOptionsPromise;
  const stdio = runAcpAgentStdio(acpOptions);
  connection = stdio.connection;
  drainFn = stdio.drain;
  // After the transport owns stdin: its `end` handler closes the input stream, and our shutdown
  // also closes the connection. Registering ours first made the transport close an already-closed
  // controller (an uncaughtException on EOF).
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  if (shuttingDown) {
    // A signal landed between bootstrap and the assignment above: run the normal drain path.
    try {
      connection.close();
    } catch {
      // ignore
    }
    await settle();
    return process.exit(0);
  }

  await connection.closed.catch(() => undefined);
  await settle();
  return process.exit(0);
}

/** True when argv selects the ACP subcommand. */
export function isAcpRequested(argv: string[]): boolean {
  const first = argv[0];
  return first === "acp" || first === "--acp";
}
