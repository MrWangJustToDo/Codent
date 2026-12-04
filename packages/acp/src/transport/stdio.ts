/**
 * The stdio transport for the ACP host.
 *
 * Split out of `agent.ts` (the handler table): this is the one place raw `process.stdin` /
 * `process.stdout` are touched, including the backpressure and EPIPE rules a long-lived child
 * process needs. The ACP app itself stays transport-agnostic (`app.connect(stream)`).
 */

import { ndJsonStream } from "@agentclientprotocol/sdk";

import { createAcpHost } from "../agent/app.js";

import type { AcpAgentOptions } from "../agent/options.js";
import type { AgentConnection } from "@agentclientprotocol/sdk";

/** The live stdio connection plus the teardown its caller must await before exiting. */
export interface AcpStdioConnection {
  connection: AgentConnection;
  /**
   * Settle every open session (lock release, extensions, per-session env).
   *
   * `connection.close()` only ends the transport; a host that exits straight after it leaves the
   * disk session lock behind with a fresh heartbeat, so the next process cannot resume that session
   * until the TTL expires.
   */
  drain: () => Promise<void>;
}

/**
 * Serve an ACP agent over stdio. Returns the live connection.
 *
 * The caller (a bin entry) owns process teardown: close the transport, `await drain()`, then exit.
 */
export function runAcpAgentStdio(options: AcpAgentOptions): AcpStdioConnection {
  const { app, drain } = createAcpHost(options);
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      const onData = (chunk: Buffer): void => {
        controller.enqueue(new Uint8Array(chunk));
        // Honour backpressure: a client that stops reading must not make this process buffer an
        // unbounded stdin backlog. `pull` resumes when the stream wants more.
        if ((controller.desiredSize ?? 1) <= 0) process.stdin.pause();
      };
      process.stdin.on("data", onData);
      process.stdin.on("end", () => controller.close());
      process.stdin.on("error", (err) => controller.error(err));
    },
    pull() {
      process.stdin.resume();
    },
    cancel() {
      process.stdin.pause();
    },
  });
  const output = new WritableStream<Uint8Array>({
    write(chunk) {
      return new Promise<void>((resolve) => {
        if ((process.stdout as unknown as { destroyed?: boolean }).destroyed) return resolve();
        process.stdout.write(chunk, () => resolve());
      });
    },
  });
  // A client that closes its end turns the next write into EPIPE. That is a normal disconnect, not
  // a crash: keep it out of the process-wide uncaught-error path.
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE") return;
    process.stderr.write(`[codent-acp] stdout error: ${error.message}\n`);
  });
  return { connection: app.connect(ndJsonStream(output, input)), drain };
}
