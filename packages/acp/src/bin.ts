#!/usr/bin/env node
/**
 * Standalone `codent-acp` entry — bootstraps a local host and serves ACP over
 * stdio. ACP clients spawn this as a child process.
 */

import { installAgentLogProcessGuards, parseModelStyle, errorMessage } from "@codent/core";
import { createRequire } from "node:module";
import { parseArgs, type ParseArgsConfig } from "node:util";

import { bootstrapAcpAgent, type AcpModelOverride } from "./bootstrap.js";
import { runAcpAgentStdio } from "./transport/stdio.js";

const requireFromBin = createRequire(import.meta.url);

/**
 * How long a shutdown waits for the sessions to settle before leaving anyway.
 *
 * Generous for a local teardown (stop the run, drain the writer, drop the lock) and short enough
 * that a client's kill never turns into a hang on a wedged session.
 */
const SHUTDOWN_DRAIN_MS = 2_000;

/** The standalone bin's own package version, reported as `agentInfo.version`. */
function acpVersion(): string {
  try {
    return (requireFromBin("../package.json") as { version: string }).version;
  } catch {
    return "0.0.1";
  }
}

/**
 * Flags the standalone bin understands (`--model/-m`, `--style`, `--base-url/-u`, `--api-key/-k`,
 * `--remote-provider`, `--system/-s`, `--max-iterations`, `--max-concurrent-tasks`,
 * `--extension-dirs`, `--mcp-config`, `--sandbox`, `--client-env`).
 *
 * Parsed by Node's STRICT `util.parseArgs`: an unknown flag (or a missing value) is an error
 * instead of a setting that is silently ignored. Positionals stay accepted and unused — an ACP
 * client may append one and the bin never had a meaning for it.
 */
const ACP_OPTIONS = {
  model: { type: "string", short: "m" },
  style: { type: "string" },
  "base-url": { type: "string", short: "u" },
  url: { type: "string" },
  "api-key": { type: "string", short: "k" },
  "remote-provider": { type: "string" },
  system: { type: "string", short: "s" },
  "max-iterations": { type: "string" },
  "max-concurrent-tasks": { type: "string" },
  "extension-dirs": { type: "string" },
  /** Legacy singular spelling kept as an alias. */
  "extension-dir": { type: "string" },
  "mcp-config": { type: "string" },
  sandbox: { type: "string" },
  "client-env": { type: "boolean" },
} as const satisfies NonNullable<ParseArgsConfig["options"]>;

function parseFlags(argv: string[]): {
  model?: AcpModelOverride;
  systemPrompt?: string;
  maxIterations?: number;
  maxConcurrentTasks?: number;
  extensionDirs?: string[];
  mcpConfigPath?: string;
  sandbox?: string;
  clientEnv: boolean;
} {
  const { values } = parseArgs({ args: argv, options: ACP_OPTIONS, allowPositionals: true, strict: true });
  // `!== undefined` rather than truthiness: `--sandbox=` must stay "" so it is rejected, not
  // treated as "flag absent".
  const get = (key: keyof typeof ACP_OPTIONS): string | undefined => {
    const value = values[key];
    return typeof value === "string" ? value : undefined;
  };
  const remoteProvider = get("remote-provider") ?? process.env.REMOTE_PROVIDER;
  const model = get("model");
  const style = get("style");
  const baseURL = get("base-url") ?? get("url");
  const apiKey = get("api-key");
  const systemPrompt = get("system");
  const rawIterations = get("max-iterations");
  const maxIterations = rawIterations !== undefined ? Number(rawIterations) : undefined;
  const rawConcurrentTasks = get("max-concurrent-tasks");
  const maxConcurrentTasks = rawConcurrentTasks !== undefined ? Number(rawConcurrentTasks) : undefined;
  const extensionDirs = (get("extension-dirs") ?? get("extension-dir"))
    ?.split(",")
    .map((dir) => dir.trim())
    .filter((dir) => dir.length > 0);
  const mcpConfigPath = get("mcp-config");
  const sandbox = get("sandbox");
  return {
    ...(model || remoteProvider || style || baseURL || apiKey !== undefined
      ? {
          model: {
            ...(model ? { model } : {}),
            style: style ? parseModelStyle(style) : undefined,
            baseURL,
            apiKey,
            ...(remoteProvider ? { remoteProvider } : {}),
          },
        }
      : {}),
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(maxIterations !== undefined && Number.isFinite(maxIterations) ? { maxIterations } : {}),
    ...(maxConcurrentTasks !== undefined && Number.isFinite(maxConcurrentTasks) ? { maxConcurrentTasks } : {}),
    ...(extensionDirs?.length ? { extensionDirs } : {}),
    ...(mcpConfigPath ? { mcpConfigPath } : {}),
    ...(sandbox !== undefined ? { sandbox } : {}),
    clientEnv: values["client-env"] === true,
  };
}

async function main(): Promise<void> {
  // This is a long-lived child process an editor spawns: a crash or a hard exit must still land the
  // buffered agent-log rows (and any extension `registerExitFlush` state) on disk. The CLI host does
  // this in its own bootstrap; the standalone `codent-acp` entry had no equivalent, so exit flushes
  // registered by extensions were written into a registry nothing ever drained.
  installAgentLogProcessGuards();

  const argv = process.argv.slice(2);
  const flags = parseFlags(argv);
  // A valueless `--sandbox` is a parser error (`argument missing`); `--sandbox=` reaches here as ""
  // and is rejected rather than silently meaning "default".
  if (flags.sandbox !== undefined && flags.sandbox !== "local" && flags.sandbox !== "native") {
    const detail = flags.sandbox === "" ? "requires a value" : `got "${flags.sandbox}"`;
    throw new Error(`--sandbox must be "local" (OS sandbox) or "native" (no OS sandbox); ${detail}`);
  }
  const optionsPromise = bootstrapAcpAgent({
    ...(flags.model ? { model: flags.model } : {}),
    // Opt-in: without it the env planes are byte-for-byte what they were before this flag existed.
    clientEnv: flags.clientEnv,
    version: acpVersion(),
    ...(flags.sandbox ? { sandbox: flags.sandbox } : {}),
    ...(flags.systemPrompt ? { systemPrompt: flags.systemPrompt } : {}),
    ...(flags.maxIterations !== undefined ? { maxIterations: flags.maxIterations } : {}),
    ...(flags.maxConcurrentTasks !== undefined ? { maxConcurrentTasks: flags.maxConcurrentTasks } : {}),
    ...(flags.extensionDirs ? { extensionDirs: flags.extensionDirs } : {}),
    ...(flags.mcpConfigPath ? { mcpConfigPath: flags.mcpConfigPath } : {}),
  });
  // Both are assigned once after bootstrap, but the declaration must precede the signal handlers
  // that read them; `prefer-const` cannot express that "declare early, assign later" shape.
  /* eslint-disable prefer-const */
  let connection: ReturnType<typeof runAcpAgentStdio>["connection"] | undefined;
  let drainFn: (() => Promise<void>) | undefined;
  /* eslint-enable prefer-const */

  /**
   * Leave only after the sessions are torn down.
   *
   * `connection.close()` ends the transport; the sessions still own their disk lock, their
   * extensions and their per-session env, and only `drain()` releases those. Exiting on the
   * transport close alone left `<id>.session.lock` on disk with a fresh heartbeat mtime, so the next
   * process (an editor's next launch, or `codent --resume`) refused the session as "open in another
   * process" for the full TTL — a client closing a tab made that conversation unresumable.
   */
  const finish = async (): Promise<void> => {
    if (drainFn) {
      await Promise.race([
        drainFn().catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_DRAIN_MS).unref?.()),
      ]);
    }
    // Let the JSON-RPC transport flush its last frame before exiting. `process.exit()` truncates
    // stdout, which a client can see as a dropped final response.
    let exited = false;
    const exit = (): void => {
      if (exited) return;
      exited = true;
      process.exit(0);
    };
    try {
      process.stdout.write("", exit);
      // The callback is not guaranteed when stdout is already destroyed; do not hang on it.
      setTimeout(exit, 50).unref?.();
    } catch {
      exit();
    }
  };

  // A signal, stdin EOF and EPIPE can all land within the same turn: exactly one of them owns the exit.
  let shuttingDown = false;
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
    void finish();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    // The client closed its end. Nothing can be delivered; exit quietly rather than crash.
    if (error.code === "EPIPE") shutdown();
  });

  const options = await optionsPromise;
  const stdio = runAcpAgentStdio(options);
  connection = stdio.connection;
  drainFn = stdio.drain;
  // After the transport owns stdin: its `end` handler closes the input stream, and our shutdown
  // also closes the connection. Registering ours first made the transport close an already-closed
  // controller (an uncaughtException on EOF).
  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  if (shuttingDown) {
    try {
      connection.close();
    } catch {
      // ignore
    }
    await finish();
    return;
  }

  await connection.closed.catch(() => undefined);
  // The normal path (stdin ended without a signal) reaches here first: drain before returning, so
  // `main` returning does not race the lock release.
  await drainFn?.().catch(() => undefined);
}

main().catch((error: unknown) => {
  process.stderr.write(`codent-acp: ${errorMessage(error)}\n`);
  process.exit(1);
});
