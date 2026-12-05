/**
 * ACP exit contract — what a client (editor, IM bridge, browser bridge) relies on when it goes away.
 *
 * Part 1 — **process matrix**: both stdio entries (`codent-acp` and `codent acp`) × both ways a client
 * leaves (stdin EOF, SIGTERM) × both env planes (local, `--client-env`) must exit cleanly AND release
 * the session lock. (The SIGTERM cells are POSIX-only: on win32 Node terminates the process
 * unconditionally, so no handler can run — the same boundary `validate-extension-flush` skips.) The lock is the visible half of teardown: the same `host.destroy` releases
 * extensions and the per-session env, and `<id>.session.lock` names its owner with the mtime as
 * heartbeat, so ONLY the session teardown removes it. Leaving it behind made the next process refuse
 * that session ("open in another process") until the TTL expired — closing a tab in an ACP client
 * made that conversation unresumable.
 *
 * The `--client-env` cells also pin the scope rule the client env documents: `.agents/**` is OUR state
 * and never travels to the client, so teardown needs no live client. They assert the client was
 * actually exercised, otherwise the cell would pass without routing anything through it.
 *
 * Part 2 — **the drain's own semantics**, which no process-level case can see:
 *  - a drain covers the sessions that exist WHEN IT RUNS (a session created after one drain is closed
 *    by the next one — the reason `drain` chains instead of memoizing a promise that has resolved);
 *  - a second caller waits for the teardown already in flight instead of returning against bridges
 *    that were marked closed but not yet released.
 *
 * Split out of `validate-acp.mjs` because that file is the mapping/conformance suite and sits at its
 * line ceiling; this one needs real child processes and its own temp workspaces.
 *
 * Run: pnpm --filter @codent/acp run validate:acp
 */

import { methods } from "@agentclientprotocol/sdk";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { TEMP_RM_OPTIONS } from "../../core/scripts/helpers/temp-cleanup.mjs";
import { createAcpHost } from "../dist/index.mjs";

import { createChecker, finish } from "./acp-report.mjs";
import { makeSession, runClient } from "./acp-session-double.mjs";

const checker = createChecker();
const check = checker.check;

/** Generous for a spawn + one session create; a regression must fail, not hang. */
const EXIT_TIMEOUT_MS = 30_000;

// ===========================================================================
// Part 1 — the process matrix: entry × how the client leaves × env plane
// ===========================================================================

const ENTRIES = [
  { label: "codent-acp (bin)", path: new URL("../dist/bin.mjs", import.meta.url), args: [] },
  // The CLI entry is the one `codent acp` uses; it had its own exit path, so it needs its own case.
  { label: "codent acp (cli)", path: new URL("../../cli/dist/index.mjs", import.meta.url), args: ["acp"] },
];

// The suite runs against the build already on disk (the runner's contract), and these cells spawn that
// build. A missing entry is a build that has not run — say so once, instead of letting eight process
// verdicts report it as an exit/drain defect on a binary that does not exist.
const missingEntries = ENTRIES.map((entry) => fileURLToPath(entry.path)).filter((path) => !existsSync(path));
if (missingEntries.length > 0) {
  console.log(
    `[validator-skip] build the entries first (pnpm build:cli, pnpm --filter @codent/acp build): missing ${missingEntries.join(", ")}`
  );
  finish(0);
}

const ENVS = [
  { label: "local", args: [], clientFs: false },
  // Per-session runtime built from the client's fs. The client advertises BOTH capabilities and then
  // answers nothing: creation and teardown must not depend on it (a real client is unreachable by the
  // time it is being torn down, and a prompt-less session has no post-create read to serve).
  { label: "--client-env", args: ["--client-env"], clientFs: true },
];

/**
 * Run one entry until it serves a session, then make the client leave in `mode`.
 *
 * Every verdict is a `check`; the workspace is per-run because `session/new` writes
 * `.agents/sessions/` under the process root, which must not be this package's directory.
 */
async function runCell(entry, env, mode) {
  const label = `${entry.label} [${env.label}] ${mode}`;
  const bin = fileURLToPath(entry.path);
  // `--sandbox native`: this harness cannot assume an OS sandbox (containers, CI), and the case is
  // about the exit path, not the sandbox.
  const workspace = mkdtempSync(join(tmpdir(), "codent-acp-stdio-"));
  const sessionsDir = join(workspace, ".agents", "sessions");
  const locks = () =>
    existsSync(sessionsDir) ? readdirSync(sessionsDir).filter((name) => name.endsWith(".session.lock")) : [];
  const child = spawn(process.execPath, [bin, ...entry.args, ...env.args, "--sandbox", "native"], {
    cwd: workspace,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, MODEL: "dummy", BASE_URL: "http://127.0.0.1:1", API_KEY: "x" },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk.toString()));

  /** Every `fs/*` the agent asked this client to serve — the client-env cells answer none of them. */
  const clientFs = [];

  try {
    const waiting = new Map();
    let buffer = "";
    const send = (payload) => child.stdin.write(`${JSON.stringify(payload)}\n`);
    /**
     * Record an agent → client request without answering it.
     *
     * The client-env cells are deliberately silent: an unresponsive client is the shape teardown
     * actually meets, so any dependency on it shows up as a hang rather than a passing cell. The
     * paths are kept for the failure detail.
     */
    const recordClientRequest = (message) => {
      if (message.method === methods.client.session.update) return; // notification
      clientFs.push({ method: message.method, path: message.params?.path });
    };

    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString();
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.method !== undefined) {
          if (message.id !== undefined) recordClientRequest(message);
          continue;
        }
        waiting.get(message.id)?.(message);
        waiting.delete(message.id);
      }
    });
    let nextId = 1;
    const request = (method, params) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = setTimeout(
          () => reject(new Error(`timeout waiting for ${method}; stderr=${stderr.slice(0, 600)}`)),
          20_000
        );
        waiting.set(id, (message) => {
          clearTimeout(timer);
          if (message.error) reject(new Error(JSON.stringify(message.error)));
          else resolve(message.result);
        });
        send({ jsonrpc: "2.0", id, method, params });
      });

    const initialized = await request("initialize", {
      protocolVersion: 1,
      clientCapabilities: env.clientFs ? { fs: { readTextFile: true, writeTextFile: true } } : {},
    });
    check(`${label}: answers initialize`, initialized.protocolVersion === 1);

    await request("session/new", { cwd: workspace, mcpServers: [] });
    check(`${label}: takes a disk session lock`, locks().length === 1, locks());

    if (env.clientFs) {
      // The client advertises full fs and answers nothing: a request here would have blocked create
      // (and, at teardown, a client that is already gone). Zero is the passing value.
      check(`${label}: creation does not depend on the client`, clientFs.length === 0, { clientFs });
    }

    /**
     * The verdict keeps the **signal**, not just the code.
     *
     * A child killed outright exits with `code: null`, which is also what a runner's OOM kill looks
     * like — and the report used to print the code alone, so a killed child read as an unexplained
     * "exits cleanly" failure while the lock it left behind read as a drain defect. Those are one
     * cause with one symptom, and it is not the drain: no teardown ran, so no lock could be dropped.
     */
    const exited = new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
    if (mode === "eof") child.stdin.end();
    else child.kill("SIGTERM");
    // A drain regression must report as a failure, not as a validator that never finishes.
    const outcome = await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(() => resolve("timeout"), EXIT_TIMEOUT_MS)),
    ]);
    const signal = typeof outcome === "object" ? outcome.signal : null;
    check(`${label}: exits instead of hanging`, outcome !== "timeout", { outcome, stderr: stderr.slice(0, 600) });
    check(`${label}: exits cleanly`, outcome?.code === 0, {
      outcome,
      stderr: stderr.slice(0, 600),
      ...(signal
        ? { hint: `killed by ${signal}: no shutdown handler ran, so the lock below is a symptom, not a second defect` }
        : {}),
    });
    check(`${label}: released the lock`, locks().length === 0, {
      locks: locks(),
      ...(signal ? { note: `the child was killed by ${signal}; teardown never had a chance to run` } : {}),
    });
  } catch (error) {
    check(`${label}: ran to a verdict`, false, {
      error: error instanceof Error ? error.message : String(error),
      stderr: stderr.slice(0, 600),
    });
  } finally {
    child.kill();
    rmSync(workspace, TEMP_RM_OPTIONS);
  }
}

// Node documents that on Windows, `SIGINT` / `SIGTERM` / `SIGKILL` all cause the unconditional
// termination of the target process: no JS signal handler runs, so the exit code and the lock are
// not a contract there. The `sigterm` cells assert a POSIX signal path; skip them on win32 instead
// of reporting a product defect for a platform where the signal has no handler semantics.
const SIGNAL_MODES = process.platform === "win32" ? ["eof"] : ["eof", "sigterm"];

for (const entry of ENTRIES) {
  for (const env of ENVS) {
    for (const mode of SIGNAL_MODES) {
      await runCell(entry, env, mode);
    }
  }
}

if (process.platform === "win32") {
  console.log("SKIP  sigterm cells: win32 terminates the process unconditionally (no signal handler runs)");
}

// ===========================================================================
// Part 2 — the drain's semantics (in-process: no process boundary to observe here)
// ===========================================================================

{
  const destroyed = [];
  let createCount = 0;
  const host = {
    async create() {
      createCount += 1;
      // `makeSession` returns `{ session, api }` — the host contract wants the session alone.
      const { session } = makeSession({ id: `s-drain-${createCount}`, diskId: `ses_drain_${createCount}` });
      return { session };
    },
    connect: () => null,
    list: () => [],
    async destroy(id) {
      destroyed.push(id);
    },
  };
  const { app, drain } = createAcpHost({ host, defaults: { model: "fake-model" }, rootPath: "/ws" });

  await runClient(app, async (cx) => {
    await cx.request(methods.agent.session.new, { cwd: "/ws", mcpServers: [] });
    await drain();
    const firstDrain = [...destroyed];

    // A session created AFTER a drain: the same guard covers it only if `drain` runs the teardown
    // again instead of handing back a promise that already resolved.
    await cx.request(methods.agent.session.new, { cwd: "/ws", mcpServers: [] });
    await drain();

    check("drain closes the sessions that exist when it runs", firstDrain.length === 1, { firstDrain });
    check("a session created after a drain is closed by the next one (chained, not memoized)", destroyed.length === 2, {
      destroyed,
    });
  });
  // The connection close itself drains too; that must not re-destroy what is already gone.
  await drain();
  check("the connection-close drain destroys nothing twice", new Set(destroyed).size === destroyed.length, {
    destroyed,
  });
  check("and it adds no further teardown", destroyed.length === 2, { destroyed });
}

{
  // A second caller (the exit path, racing `conn.closed`) must wait for the teardown in flight:
  // `closeAll` marks a bridge closed BEFORE awaiting `destroy`, so an implementation that answers
  // from an "already closed" snapshot would let the process exit before the lock is released.
  let releaseDestroy;
  const gated = new Promise((resolve) => (releaseDestroy = resolve));
  let destroyFinished = false;
  const host = {
    async create() {
      const { session } = makeSession({ id: "s-gate", diskId: "ses_gate" });
      return { session };
    },
    connect: () => null,
    list: () => [],
    async destroy() {
      await gated;
      destroyFinished = true;
    },
  };
  const { app, drain } = createAcpHost({ host, defaults: { model: "fake-model" }, rootPath: "/ws" });

  await runClient(app, async (cx) => {
    await cx.request(methods.agent.session.new, { cwd: "/ws", mcpServers: [] });
    const first = drain();
    let secondResolvedEarly = false;
    const second = drain().then(() => {
      if (!destroyFinished) secondResolvedEarly = true;
    });
    // Let the teardown reach `destroy` before anyone releases it, so "early" is actually observable.
    await new Promise((resolve) => setTimeout(resolve, 50));
    releaseDestroy();
    await Promise.all([first, second]);
    check("a second drain waits for the teardown in flight instead of returning early", !secondResolvedEarly);
  });
}

finish(checker.failures);
