#!/usr/bin/env node
/**
 * Unified CLI host bootstrap — single source of truth for both the development
 * host (`@codent/cli` bin) and the self-contained release host (`codent-cli`).
 *
 * Everything that is host logic lives here exactly once:
 *
 *   loadEnv → version/help → ACP intercept → parseCliArgs
 *           → CoreEnv plane → Provider plane → config-editor gate
 *           → LocalAgentAdapter → render(App)
 *
 * The only thing that differs between the two hosts is whether the remote
 * planes are available. `@codent/server/client` (`createRemoteEnv` and the
 * remote AgentSession host) is NOT imported here — it is injected by the caller
 * via {@link CliHostServerFactories}. The self-contained release host omits it
 * (its bundle must stay free of `@codent/server`), so the remote env/session
 * planes degrade with a clear error instead of importing server code.
 * `--remote-provider` uses the shared Core provider catalog loader.
 */

import {
  AdapterProvider,
  App,
  ConfigEditor,
  CoreEnvProvider,
  NativeTerminalImageSurface,
  NativeTerminalImageSurfaceProvider,
  InputScopeProvider,
  initConfig,
  initHighlighter,
  configureEnv,
  useAgent,
  useConfig,
  useSize,
  useWorkspaceInfo,
  isAlternateScreenActive,
  mouseModeReleaseSequence,
  resetSgrMouse,
  resetWheelAsArrows,
  wheelModeReleaseSequence,
  beginRuntimeSuspend,
  beginExitSequence,
  useEditorHandoff,
} from "@codent/app";
import {
  createDirectModelProvider,
  installAgentLogProcessGuards,
  loadModelsConfigFromFile,
  MAX_AGENT_ITERATIONS,
  parseModelsConfig,
  registerCoreEnv,
  registerModelProvider,
  errorMessage,
} from "@codent/core";
import { createNodeEnv, resolveStartupEnvModelInfo } from "@codent/node";
import { config as loadEnv } from "dotenv";
import { render } from "ink";
import { useEffect, useState } from "react";

import { isAcpRequested, runAcpCommand } from "./acp-command.js";
import { cliVersion, isHelpRequested, isVersionRequested, parseCliArgs, type ParsedCliConfig } from "./args.js";
import { readClipboardImage } from "./clipboard.js";
import { launchEditor } from "./editor.js";
import { saveInitialModelsConfig } from "./initial-models-config.js";
import { LocalAgentAdapter } from "./local-adapter.js";
import { encodeTerminalImageFrame, type TerminalImagePlacement } from "./terminal-image-output.js";
import {
  TerminalImageInputStream,
  requiresTerminalImageInputFiltering,
  negotiateTerminalImageProtocol,
} from "./terminal-image-protocol.js";
import { TerminalRenderLease } from "./terminal-render-lease.js";
import { TerminalTitle } from "./terminal-title.js";

import type { EditorTarget } from "@codent/app";
import type { AgentSessionHost, CoreEnv } from "@codent/core";
import type { Instance } from "ink";

/**
 * Remote-plane factories the host CAN reach. Injected by hosts that bundle
 * `@codent/server/client` (the dev `@codent/cli`); omitted by the release host.
 */
export interface CliHostServerFactories {
  /** Build a remote CoreEnv for a server URL (`--remote-env` / remote-session workspace). */
  createRemoteEnv(url: string): Promise<CoreEnv>;
  /** Build a remote AgentSession host for a server URL (`--remote-session`). */
  createRemoteAgentSessionHost(opts: { baseUrl: string }): AgentSessionHost;
}

export interface CliHostOptions {
  /** Product/display name — purely cosmetic (help screen + OSC-0 terminal title). */
  productName: string;
  /** Remote-plane factories. Absent → remote env/session unavailable with a clear error. */
  server?: CliHostServerFactories;
}

/**
 * Upper bound on teardown during exit; a hung hook must not keep the process alive.
 *
 * This does NOT guarantee the chain finishes — extension deactivate is bounded at 60s PER extension,
 * and the cross-process session lock release plus the background-job kill sit several steps behind
 * it. What the budget buys is time for the common case: at 2s a single slow `deactivate` cut the
 * chain off routinely, leaving `<id>.session.lock` on disk (the next resume then waits out the TTL)
 * and detached jobs running. At 5s those paths usually reach the release steps, and a SECOND Ctrl+C
 * exits immediately (`exitStarted` handler) instead of leaving the user waiting.
 *
 * Two limits worth knowing: the node env's exit hook only reaps detached children THIS process
 * spawned (with `--remote-env` / `--remote-session` the commands ran on the server, so nothing here
 * can reach them), and a lock left by an early exit is reclaimed by its 120s TTL.
 */
const EXIT_TEARDOWN_TIMEOUT_MS = 5000;

/**
 * How soon after the first `exit()` a duplicate is treated as PROGRAMMATIC rather than as the user's
 * second chord.
 *
 * The `--help` screen arms a 150ms timer that calls `exit()`; without this window a Ctrl+C in that
 * interval made the timer's call look like the escape hatch and killed the teardown it had just
 * started. A user who is actually waiting on a hung teardown presses again well after this.
 */
const EXIT_DUPLICATE_GRACE_MS = 250;

/**
 * Upper bound on the wait for the frame that carries the exit summary.
 *
 * Not a sleep — a ceiling. The commit lands within a tick and the renderer paints within one
 * `maxFps` slot (~33 ms at 30 fps), so this only fires when the summary cannot be shown at all
 * (a screen that never mounts it, a renderer already gone); the host then prints the lines itself.
 */
const EXIT_SUMMARY_PAINT_MS = 400;

/**
 * Quiet window between releasing the renderer and touching the terminal again.
 *
 * With `renderProcess` the last frame's bytes are written by the renderer's worker, so a write
 * issued in the same tick can land in the middle of a row. Short: nothing else is painted after
 * `unmount`, so this is a drain, not a race.
 */
const EXIT_REPORT_FLUSH_MS = 50;

/** CSI hide — re-sent after every frame so the hardware cursor stays off. */
const HIDE_NATIVE_CURSOR = "\x1b[?25l";

function hideNativeCursor(): void {
  const stdout = process.stdout;
  if (stdout.isTTY) {
    stdout.write(HIDE_NATIVE_CURSOR);
  }
}

/**
 * Leave the cursor on a fresh line below everything the renderer painted.
 *
 * The renderer's own `done()` does exactly this (bottom row, then a newline), but the process
 * worker it runs in is killed as the instance is destroyed, so the sequence is a race the host
 * must not depend on. Without it the cursor is wherever the last frame left it — the input caret,
 * mid-frame — and the shell prompt is drawn inside the transcript.
 *
 * Nothing is erased: the bottom row plus one newline scrolls the frame up by a row (into the
 * terminal's own scrollback, where the transcript already lives), exactly like a normal frame.
 */
function parkCursorBelowFrame(): void {
  const stdout = process.stdout;
  const rows = stdout.isTTY ? (stdout.rows ?? 0) : 0;
  if (rows < 1) return;
  try {
    stdout.write(`\x1b[${rows};1H\n`);
  } catch {
    // stdout already closed — nothing left to position
  }
}

/** Resolve the launch sandbox: explicit flag > `SANDBOX_ENV` > `local` (OS sandbox). */
function resolveSandboxMode(productName: string, value: string | undefined): "local" | "native" {
  if (value !== undefined && value !== "local" && value !== "native") {
    const detail = value === "" ? "requires a value" : `got "${value}"`;
    console.error(`[${productName}] --sandbox must be "local" (OS sandbox) or "native" (no OS sandbox); ${detail}.`);
    process.exit(1);
  }
  if (value) return value;
  return process.env.SANDBOX_ENV === "native" ? "native" : "local";
}

/**
 * Parse the command line, or print the parser's one-line message and exit.
 *
 * The parser is strict (`util.parseArgs`), so an unknown flag or a missing value is an error
 * instead of a silently ignored setting; this is the single place that turns it into a host error.
 */
function parseArgsForHost(productName: string, argv: string[]): ParsedCliConfig {
  try {
    return parseCliArgs(argv);
  } catch (error) {
    // `--help` wins over a broken command line: asking for help with a typo'd flag must render the
    // help screen (which reads only host defaults, not the flags), not an error. `--version` is
    // already answered before any parsing.
    if (isHelpRequested(argv)) return parseCliArgs(["--help"]);
    console.error(`[${productName}] ${errorMessage(error)}`);
    process.exit(1);
  }
}

/** Reject an iteration budget the schema would reject, with the bound the user can act on. */
function assertMaxIterations(productName: string, value: number): void {
  if (Number.isInteger(value) && value >= 1 && value <= MAX_AGENT_ITERATIONS) return;
  console.error(
    `[${productName}] --max-iterations must be an integer between 1 and ${MAX_AGENT_ITERATIONS} (got ${value}).`
  );
  process.exit(1);
}

/**
 * Bootstrap the CLI host and render the TUI. Resolves once the TUI is mounted;
 * the process stays alive via the ink renderer and exits through the adapter's
 * `exit` callback (or a fatal startup error).
 */
export async function bootstrapCliHost(options: CliHostOptions): Promise<void> {
  const argv = process.argv.slice(2);

  if (isVersionRequested(argv)) {
    console.log(cliVersion());
    process.exit(0);
  }

  loadEnv({ quiet: true });

  // Land buffered agent-log entries (and any fatal error) on disk even when the
  // process crashes or is hard-exited before the 250 ms batch flush fires.
  installAgentLogProcessGuards();

  // `codent acp` — headless Agent Client Protocol server. Intercepted before the
  // TUI boots: stdout must carry only JSON-RPC frames (never a rendered transcript).
  // Flags after the subcommand configure the model directly (`codent acp --model …`).
  //
  // The ACP host has its own session seam, so this branch forwards the launch settings it can
  // honour: the model connection, `--system`, `--max-iterations`, `--max-concurrent-tasks`,
  // `--extension-dirs`, `--mcp-config` and the host version. `--resume` / `--continue` are
  // protocol-driven in ACP (the client chooses the session), so they are not forwarded.
  if (isAcpRequested(argv) && !isHelpRequested(argv)) {
    // Flags this shell declares but the ACP host cannot honour: sessions, workspace roots and resume
    // are negotiated by the ACP client, so forwarding them would be a silent drop — the same failure
    // the parser now refuses for unknown flags.
    const unsupported = argv
      .slice(1)
      .find((arg) => ["--remote-env", "-R", "--remote-session", "--continue", "-c", "--resume", "-r"].includes(arg));
    if (unsupported) {
      console.error(
        `[${options.productName}] codent acp does not take ${unsupported}: sessions, workspace roots and resume are negotiated by the ACP client.`
      );
      process.exit(1);
    }
    const acpConfig = parseArgsForHost(options.productName, argv.slice(1));
    assertMaxIterations(options.productName, acpConfig.maxIterations);
    const acpSandbox = resolveSandboxMode(options.productName, acpConfig.sandbox);
    await runAcpCommand(
      acpConfig.modelExplicit || acpConfig.remoteProvider
        ? {
            ...acpConfig.modelOverrides,
            ...(acpConfig.remoteProvider ? { remoteProvider: acpConfig.remoteProvider } : {}),
          }
        : undefined,
      // `--client-env` opts into borrowing the client's fs/terminal per session.
      {
        clientEnv: acpConfig.clientEnv === true,
        version: cliVersion(),
        sandbox: acpSandbox,
        ...(acpConfig.systemPrompt ? { systemPrompt: acpConfig.systemPrompt } : {}),
        maxIterations: acpConfig.maxIterations,
        ...(acpConfig.maxConcurrentTasks !== undefined ? { maxConcurrentTasks: acpConfig.maxConcurrentTasks } : {}),
        ...(acpConfig.extensionDirs?.length ? { extensionDirs: acpConfig.extensionDirs } : {}),
        ...(acpConfig.mcpConfigPath ? { mcpConfigPath: acpConfig.mcpConfigPath } : {}),
      }
    );
  }

  // Reached with a leading `acp` only via `codent acp --help` (the intercept above skips help): drop
  // the subcommand so it does not become the initial prompt.
  const appConfig = parseArgsForHost(options.productName, isAcpRequested(argv) ? argv.slice(1) : argv);
  assertMaxIterations(options.productName, appConfig.maxIterations);
  const sandboxMode = resolveSandboxMode(options.productName, appConfig.sandbox);
  /** Set once the TUI mounts; the exit path unmounts through it so the alternate screen is left. */
  let inkInstance: Instance | undefined;
  /**
   * Set by the explicit exit path once it has unmounted the renderer itself.
   *
   * The `process.once("exit")` restore below exists for paths that exit WITHOUT unmounting. When
   * the explicit path already ran, that restore is not a safety net — it is a duplicate, and the
   * screen-switch sequence it writes would be the last thing the process ever prints, right after
   * the frame it released and the cursor it parked.
   */
  let terminalRestored = false;
  /**
   * Set by the first `exit()`; a later duplicate is either a second chord (the escape hatch) or a
   * programmatic re-entry, which the timestamp distinguishes.
   */
  let exitStarted = false;
  /** When the first `exit()` began — see {@link EXIT_DUPLICATE_GRACE_MS}. */
  let exitStartedAt = 0;
  /**
   * Resolves the exit path once the renderer has painted a frame, or `null` when nobody waits.
   *
   * The exit summary is a frame row (`ExitSummary`, mounted by `App`), so the host must let that
   * frame land before it unmounts — otherwise the summary is released before it is ever drawn and
   * the user sees an exit with no outcome. This is the signal, not a sleep: teardown blocks the
   * event loop (LSP/MCP/extension shutdown all run sync-ish inside `destroy`), so a wait placed
   * after it would resolve only once the window is gone.
   *
   * One slot, not a queue: the exit path runs once, and a second exit chord while the first is
   * waiting finds the same waiter (armed already) instead of racing a second teardown.
   */
  let exitPaintWaiter: (() => void) | null = null;

  /** Clear the currently placed image. */
  function clearTerminalImageOutput(): void {
    if (!activeTerminalImage) return;
    try {
      const output = encodeTerminalImageFrame(null, activeTerminalImage);
      if (output) process.stdout.write(output);
    } catch {
      // The terminal may already be closed; cleanup must remain best-effort.
    }
    activeTerminalImage = null;
  }

  function clearTerminalImage(): void {
    clearTerminalImageOutput();
    terminalImageSurface.clear();
  }

  function framePainted(isCurrent: () => boolean): void {
    hideNativeCursor();
    if (!terminalImageProtocolResolved && !exitStarted) {
      terminalImageProtocolResolved = true;
      terminalImageNegotiation = negotiateTerminalImageProtocol({
        stream: terminalImageInput,
        isTty: process.stdout.isTTY === true && process.stdin.isTTY === true,
        screenReader: process.env.INK_SCREEN_READER === "true",
        environment: process.env,
      })
        .then((protocol) => {
          if (isCurrent() && !exitStarted) terminalImageSurface.setProtocol(protocol);
        })
        .catch(() => {
          if (isCurrent() && !exitStarted) terminalImageSurface.setProtocol(null);
        });
    }
    // Refresh Kitty after sibling layout; iTerm2 ECH must wait for a pre-paint hook.
    if (terminalImageSurface.getSnapshot().protocol === "kitty") terminalImageSurface.refreshPlacement();
    const imageSnapshot = terminalImageSurface.getSnapshot();
    if (imageSnapshot.revision > terminalImageScheduledRevision) {
      terminalImageScheduledRevision = imageSnapshot.revision;
      const frame = imageSnapshot.frame;
      const next =
        frame && imageSnapshot.protocol
          ? {
              protocol: imageSnapshot.protocol,
              imageId: 1,
              version: frame.version,
              data: frame.data,
              x: frame.x,
              y: frame.y,
              columns: frame.width,
              rows: frame.height,
              aspectRatio: frame.aspectRatio,
              cellPixelWidth: imageSnapshot.cellPixelWidth ?? undefined,
              cellPixelHeight: imageSnapshot.cellPixelHeight ?? undefined,
            }
          : null;
      const output = encodeTerminalImageFrame(next, activeTerminalImage);
      if (output) {
        try {
          process.stdout.write(output, (error) => {
            if (isCurrent() && error && activeTerminalImage?.version === next?.version) {
              activeTerminalImage = null;
              terminalImageSurface.setProtocol(null);
            }
          });
          activeTerminalImage = next;
        } catch {
          activeTerminalImage = null;
          terminalImageSurface.setProtocol(null);
        }
      }
    }
    const waiter = exitPaintWaiter;
    if (!waiter) return;
    if (!useAgent.getReadonlyState().exitSummaryCommitted) return;
    exitPaintWaiter = null;
    waiter();
  }

  /**
   * Wait for the frame that carries the exit summary, bounded by `EXIT_SUMMARY_PAINT_MS`.
   *
   * `false` means it never became a frame — the current screen does not mount `ExitSummary` — and
   * the host is then the only one that can still put the lines in front of the user.
   */
  function waitForExitPaint(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const settle = (painted: boolean) => {
        clearTimeout(timer);
        if (exitPaintWaiter === onPaint) exitPaintWaiter = null;
        resolve(painted);
      };
      const onPaint = () => settle(true);
      const timer = setTimeout(() => settle(false), EXIT_SUMMARY_PAINT_MS);
      exitPaintWaiter = onPaint;
    });
  }

  // Cosmetic host identity — purely display: help screen + OSC-0 terminal title.
  appConfig.productName = options.productName;
  // Capability-derived help gating. `acp` is truthful as a constant: the subcommand lives in this
  // shell, not in an injected factory. The remote env/session planes need `@codent/server/client`,
  // which the release host deliberately omits — advertising them there made `--help` list flags
  // that immediately exit(1). `--remote-provider` is NOT gated: it lives in core (global fetch).
  appConfig.acp = true;
  appConfig.remotePlanes = Boolean(options.server?.createRemoteEnv || options.server?.createRemoteAgentSessionHost);

  if (isHelpRequested(argv)) {
    useConfig.getActions().setHelpRequested(true);
  }

  const remoteEnv = appConfig.remoteEnv;
  const remoteSession = appConfig.remoteSession;
  const remoteProvider = appConfig.remoteProvider;

  // A remote plane requested without the factory that would serve it (release
  // host): fail loudly rather than silently dropping the flag.
  if (remoteEnv && !options.server?.createRemoteEnv) {
    console.error(
      `[${options.productName}] --remote-env is not available in this build (no @codent/server client). ` +
        `Use the development host (@codent/cli) for remote workspaces, or run without --remote-env.`
    );
    process.exit(1);
  }
  if (remoteSession && !options.server?.createRemoteAgentSessionHost) {
    console.error(
      `[${options.productName}] --remote-session is not available in this build (no @codent/server client). ` +
        `Use the development host (@codent/cli) for remote sessions, or run without --remote-session.`
    );
    process.exit(1);
  }

  // Boundary guard — the three remote planes are orthogonal on the client EXCEPT
  // `--remote-session`, which runs the whole agent loop server-side and therefore
  // cannot be combined with `--remote-env` / `--remote-provider` on the same
  // client. Local LLM settings travel to the server via `--model`; the server
  // itself may still register its own REMOTE_ENV / REMOTE_PROVIDER.
  if (remoteSession && (remoteEnv || remoteProvider)) {
    const conflicts = [remoteEnv ? "--remote-env" : "", remoteProvider ? "--remote-provider" : ""]
      .filter(Boolean)
      .join(" / ");
    console.error(
      `[${options.productName}] --remote-session cannot be combined with ${conflicts}: the agent loop runs server-side, so this client cannot also proxy its workspace or LLM keys.`
    );
    console.error(`  Use --model <id> to push local LLM settings to the server, or configure`);
    console.error(`  REMOTE_ENV / REMOTE_PROVIDER on the remote server itself.`);
    process.exit(1);
  }

  // CoreEnv plane — workspace fs/shell (`--remote-env` / REMOTE_ENV, or local).
  let coreEnv: CoreEnv;
  if (remoteEnv) {
    try {
      coreEnv = await options.server!.createRemoteEnv(remoteEnv);
      registerCoreEnv(coreEnv);
      console.log(`[${options.productName}] Connected to remote CoreEnv: ${remoteEnv} (rootPath=${coreEnv.rootPath})`);
    } catch (err) {
      console.error(`[${options.productName}] Failed to connect to remote CoreEnv at ${remoteEnv}`);
      console.error(`  ${errorMessage(err)}`);
      console.error(`  Make sure the server is running: pnpm start:server`);
      process.exit(1);
    }
  } else if (remoteSession) {
    // Remote session: the agent runs on the server's CoreEnv, so the workspace
    // panel (file tree / preview / diff / git) must show the server's filesystem
    // too, not the CLI's local one. Reuse the same remote CoreEnv client as
    // `--remote-env`; an explicit `--remote-env` above still takes precedence.
    try {
      coreEnv = await options.server!.createRemoteEnv(remoteSession);
      registerCoreEnv(coreEnv);
      console.log(
        `[${options.productName}] Remote session: workspace CoreEnv from server ${remoteSession} (rootPath=${coreEnv.rootPath})`
      );
    } catch (err) {
      console.error(`[${options.productName}] Failed to connect to remote CoreEnv at ${remoteSession}`);
      console.error(`  ${errorMessage(err)}`);
      console.error(`  Make sure the server is running: pnpm start:server`);
      process.exit(1);
    }
  } else {
    coreEnv = createNodeEnv({
      rootPath: process.cwd(),
      mode: sandboxMode === "native" ? "native" : "os",
      localImageGeneration: !remoteProvider,
    });
    registerCoreEnv(coreEnv);
  }

  // Remote session + no explicit `--model*` flag + no `--remote-provider`: defer
  // model resolution to the server's own `.env` provider instead of shipping local
  // defaults across the wire. Pass an explicit `--model` (or `--remote-provider`)
  // to keep model control client-side.
  if (remoteSession && !remoteProvider && !appConfig.modelExplicit) {
    appConfig.model = "";
    appConfig.style = undefined;
    appConfig.baseURL = undefined;
    appConfig.apiKey = undefined;
    appConfig.modelInfo = undefined;
    console.log(
      `[${options.productName}] Remote session: no explicit --model, deferring model to the server provider.`
    );
  }

  // File/proxy entries are resolved once by initConfig; keep a direct fallback for hosts without a catalog.
  const modelProvider = remoteProvider ? undefined : createDirectModelProvider(appConfig);
  if (modelProvider) registerModelProvider(modelProvider);

  if (remoteSession) {
    console.log(`[${options.productName}] Remote Agent Session configured: ${remoteSession}`);
  }

  configureEnv({ allowNonBrowserUpdates: true });

  const terminalImageSurface = new NativeTerminalImageSurface();
  const terminalRenderLease = new TerminalRenderLease();
  let editorHandoffInFlight = false;
  const terminalImageInput = new TerminalImageInputStream(process.stdin, (data) => process.stdout.write(data));
  const terminalImageInputFiltering =
    process.stdout.isTTY === true &&
    process.stdin.isTTY === true &&
    process.env.INK_SCREEN_READER !== "true" &&
    requiresTerminalImageInputFiltering(process.env);
  let terminalImageInputConnected = false;
  const connectTerminalImageInput = (): void => {
    if (terminalImageInputFiltering && !terminalImageInputConnected) {
      process.stdin.pipe(terminalImageInput);
      terminalImageInputConnected = true;
    }
  };
  const disconnectTerminalImageInput = (): void => {
    if (terminalImageInputConnected) {
      process.stdin.unpipe(terminalImageInput);
      terminalImageInputConnected = false;
    }
  };
  connectTerminalImageInput();
  let terminalImageProtocolResolved = false;
  let terminalImageNegotiation: Promise<void> = Promise.resolve();
  let terminalImageScheduledRevision = 0;
  let activeTerminalImage: TerminalImagePlacement | null = null;
  terminalImageSurface.subscribe(() => {
    const snapshot = terminalImageSurface.getSnapshot();
    const current = activeTerminalImage;
    if (!current) return;
    if (
      !snapshot.frame ||
      snapshot.protocol !== current.protocol ||
      snapshot.frame.version !== current.version ||
      snapshot.frame.x !== current.x ||
      snapshot.frame.y !== current.y ||
      snapshot.frame.width !== current.columns ||
      snapshot.frame.height !== current.rows ||
      snapshot.cellPixelWidth !== (current.cellPixelWidth ?? null) ||
      snapshot.cellPixelHeight !== (current.cellPixelHeight ?? null)
    ) {
      // Clear before the next React render so iTerm2 ECH cannot erase new text.
      clearTerminalImageOutput();
    }
  });

  // First-run config detection: if no `.agents/config/models.json` exists, the
  // user passed no explicit model flags, and there is no remote provider/session
  // to supply MODEL, enter the config editor before initializing the session. The
  // editor writes a config via the same file source the unified pipeline reads,
  // so startup continues through the exact same load path as an existing config.
  const helpRequested = isHelpRequested(process.argv.slice(2));
  const needsConfigEditor =
    !helpRequested &&
    !remoteSession &&
    !remoteProvider &&
    !appConfig.modelExplicit &&
    !appConfig.model?.trim() &&
    !(await loadModelsConfigFromFile(undefined, coreEnv).catch(() => null));

  if (!remoteProvider && (!remoteSession || appConfig.modelExplicit)) {
    const env = { ...process.env };
    appConfig.resolveEnvModelInfo = (model, style) => resolveStartupEnvModelInfo(env, model, style);
  }

  if (!needsConfigEditor) {
    try {
      await initConfig(appConfig, coreEnv);
    } catch (error) {
      if (!remoteProvider) throw error;
      console.error(
        `[${options.productName}] Failed to connect to remote model provider at ${remoteProvider}: ${errorMessage(error)}`
      );
      process.exit(1);
    }
    await useWorkspaceInfo.getActions().init(coreEnv);
  }

  /** Render the same tree on initial mount and after an editor handoff. */
  function renderApp(): Instance {
    return render(
      <NativeTerminalImageSurfaceProvider surface={terminalImageSurface}>
        <CoreEnvProvider value={coreEnv}>
          <AdapterProvider value={adapter}>
            <TerminalTitle />
            <Bootstrap />
          </AdapterProvider>
        </CoreEnvProvider>
      </NativeTerminalImageSurfaceProvider>,
      {
        maxFps: 30,
        exitOnCtrlC: false,
        terminalBuffer: true,
        renderProcess: false,
        stdin: terminalImageInputFiltering ? (terminalImageInput as unknown as NodeJS.ReadStream) : process.stdin,
        onRender: terminalRenderLease.bind(framePainted),
        standardReactLayoutTiming: true,
      }
    );
  }

  /**
   * Hand the terminal to the user's editor, then take it back.
   *
   * `beginRuntimeSuspend()` is what makes this not a shutdown: the app's unmount path would otherwise
   * dispose the runtime and its session, killing whatever run is in flight. With the flag set the
   * session survives the unmount, and the mount below re-binds it instead of building another one.
   */
  async function openInEditor(target: EditorTarget): Promise<void> {
    if (exitStarted || editorHandoffInFlight) return;
    editorHandoffInFlight = true;
    terminalRenderLease.release();
    beginRuntimeSuspend();
    await terminalImageNegotiation;
    if (exitStarted) return;
    clearTerminalImage();
    try {
      inkInstance?.unmount();
    } catch {
      // already unmounted — nothing to release
    }
    disconnectTerminalImageInput();
    terminalImageInput.resetNegotiation();
    terminalImageSurface.setProtocol(null);
    terminalImageProtocolResolved = false;
    // Nothing may paint while the editor owns the terminal. Unmounting also leaves the alternate
    // screen and releases raw mode, which is exactly the handover the editor needs; the renderer is
    // re-created afterwards rather than asked to diff against a screen it no longer owns.
    try {
      const notice = await launchEditor(target);
      if (notice) useEditorHandoff.getActions().setNotice(notice);
    } finally {
      // A failed handoff must still leave a UI behind: the terminal was handed over, so a throw here
      // would strand the user on a blank screen with no way back.
      editorHandoffInFlight = false;
      if (!exitStarted) {
        connectTerminalImageInput();
        inkInstance = renderApp();
      }
    }
  }

  const adapter = new LocalAgentAdapter({
    exit: (report) => {
      // One exit, one teardown. `/quit` and Ctrl+C both land here and a user can hit Ctrl+C twice,
      // which used to run the whole sequence twice: two destroys, two unmounts, and — now that the
      // report has two possible owners — a second copy of a summary the frame already carries.
      //
      // A SECOND chord while teardown is running is the escape hatch, not a repeat: teardown is
      // bounded but a slow extension can still own the wait, and there is nothing left to save by
      // then (the report already ran). Exit immediately instead of leaving the user stuck at a
      // prompt that ignores them.
      //
      // Only a LATER duplicate counts. `--help` arms a 150ms timer that calls `exit()`, so a Ctrl+C
      // inside that window would otherwise be followed by a programmatic "second exit" that hard-kills
      // the teardown it just started.
      if (exitStarted) {
        if (Date.now() - exitStartedAt >= EXIT_DUPLICATE_GRACE_MS) process.exit(0);
        return;
      }
      exitStarted = true;
      exitStartedAt = Date.now();
      // Tell the UI layer the renderer is on its way out BEFORE anything unmounts: a cleanup that asks
      // the renderer to switch buffers writes to the dead render worker ("Render worker error: write
      // EPIPE" — the workspace panel's alternate-screen restore was the one doing it). `exitWithSummary`
      // marks it too; hosts can reach `exit()` without that helper (the `--help` screen), so the
      // host-side invariant is stated here as well. Idempotent.
      beginExitSequence();
      const lines = report && report.length > 0 ? report : null;
      // Teardown (`session:shutdown` → per-extension flush → deactivate → MCP/background kill) lives
      // behind `adapter.destroy()`; the app's unmount only fires it as `void`. Await it (bounded, so a
      // hung hook cannot keep the process alive) or the "guaranteed" exit flush is best-effort.
      void (async () => {
        // The painted summary comes FIRST, before anything that can block or repaint.
        //
        // The app hands the lines to the frame (`beginExit`) and to `adapter.exit`, and the frame is
        // the only placement that is actually right: the host has no idea where the frame ends — the
        // cursor the renderer leaves is the input caret, mid-frame — so the report used to be
        // written over the frame's own tail (the input's bottom border and the footer). Painting it
        // as a frame row puts it below the footer by construction, and the renderer's scrollback math
        // puts it in the transcript.
        //
        // Skipped when there is nothing to report (a `--help` exit, a session that never talked to a
        // model): waiting would only delay the exit.
        //
        // Order matters: `destroy()` runs the LSP/MCP shutdown on the event loop, so a frame asked
        // for after it never lands — the paint would still be pending when the instance is unmounted.
        const summaryPainted = lines ? await waitForExitPaint() : false;

        // In-process terminal buffer submission is complete before teardown.
        if (summaryPainted) {
          await new Promise<void>((resolve) => setTimeout(resolve, EXIT_REPORT_FLUSH_MS));
        }

        await Promise.race([
          adapter.destroy().catch(() => {}),
          new Promise<void>((resolve) => setTimeout(resolve, EXIT_TEARDOWN_TIMEOUT_MS)),
        ]);

        // Release the renderer, then take the terminal back on our own terms.
        //
        // `unmount()` restores the terminal (leaves the alternate screen, shows the cursor), and the
        // process-exit restore below — there for paths that never unmount — is suppressed through
        // `terminalRestored` so it cannot write a screen-switch sequence over what we print here.
        //
        // The workspace panel owns the alternate screen while it is up, and a summary painted into
        // it is discarded with it. Read the ownership BEFORE unmounting (the panel's own cleanup
        // clears the flag) and leave the screen explicitly, so the order is leave → print rather
        // than "leave, whenever the renderer gets to it, around the report".
        const ownsAlternateScreen = isAlternateScreenActive();
        terminalRenderLease.release();
        clearTerminalImage();
        try {
          inkInstance?.unmount();
        } catch {
          // already unmounted (double exit chord) — nothing to restore
        }
        if (ownsAlternateScreen && process.stdout.isTTY) {
          try {
            process.stdout.write("\x1b[?1049l");
          } catch {
            // stdout already closed — nothing to restore
          }
        }
        terminalRestored = true;
        // One quiet beat after the in-process buffer has handed off the final frame.
        setTimeout(() => {
          // Two things have to hold once the renderer is gone, and neither is its job any more:
          // the cursor must sit BELOW the frame it released (otherwise the shell prompt is drawn
          // inside the transcript), and the summary must be on screen exactly once.
          parkCursorBelowFrame();
          // One owner per report. A painted summary is already in front of the user unless the
          // frame that carried it is gone (the alternate screen was just discarded) or it never
          // painted at all; only then does the host write the lines itself.
          if (lines && !(summaryPainted && !ownsAlternateScreen)) {
            process.stdout.write(`${lines.join("\n")}\n`);
          }
          process.exit(0);
        }, EXIT_REPORT_FLUSH_MS);
      })();
    },
    readClipboardImage,
    openInEditor,
    env: coreEnv,
    provider: modelProvider,
    // Only the locally-built Node env is ours to destroy; a remote env is borrowed.
    ownsEnv: !remoteEnv && !remoteSession,
    // A remote workspace has no local file to edit. The capability stays wired so the panel can
    // explain the refusal in its footer instead of hiding the key without a reason.
    remoteWorkspace: Boolean(remoteEnv || remoteSession),
    ...(options.server?.createRemoteAgentSessionHost
      ? { createRemoteAgentSessionHost: options.server.createRemoteAgentSessionHost }
      : {}),
  });

  /**
   * Startup gate. When a first-run config is required, show the ConfigEditor and
   * only initialize the session once it has been written; otherwise initConfig has
   * already run above and we render the main App directly.
   */
  function Bootstrap() {
    const [ready, setReady] = useState(!needsConfigEditor);

    useEffect(() => {
      if (!needsConfigEditor || !ready) return;
      void initConfig(appConfig, coreEnv);
    }, [ready]);

    if (!ready) {
      // The wizard replaces the chat screen, so it takes the `main` input scope. Without a scope its
      // handlers stay inert by design (`useSurfaceInput` never subscribes outside one) and the
      // first-run setup would not accept a single keystroke.
      return (
        <InputScopeProvider value="main">
          <ConfigEditor
            onDone={() => setReady(true)}
            onCancel={() => process.exit(0)}
            parseModelsConfig={parseModelsConfig}
            saveModelsConfig={(config) => saveInitialModelsConfig(coreEnv, config)}
          />
        </InputScopeProvider>
      );
    }
    return <App />;
  }

  useSize.getActions().init();

  // Last-resort restore for a path that exits without unmounting (fatal bootstrap error, a
  // signal, an external `process.exit`). Ink's own unmount already writes the leave-alt-screen
  // sequence; the sequences are idempotent, and they matter when the workspace panel owns the
  // alternate screen at exit. The wheel mode is handed back only if the panel claimed it — this
  // used to write `1007h`, i.e. arm the very mode the panel was supposed to give up, which left a
  // terminal that started with it off holding it on afterwards. The mouse-reporting mode the focused
  // tree claims rides in the same write: leaving 1000/1006 on would hand the user a terminal that
  // reports clicks into whatever they run next.
  process.once("exit", () => {
    if (!process.stdout.isTTY) return;
    // The explicit exit path already released the renderer and parked the cursor below the frame;
    // adding this sequence after it would leave the screen-switch as the last bytes the process
    // ever writes.
    if (terminalRestored) return;
    try {
      process.stdout.write(`${wheelModeReleaseSequence()}${mouseModeReleaseSequence()}\x1b[?1049l\x1b[?25h`);
      // Nothing is left to hand back after this write.
      resetWheelAsArrows();
      resetSgrMouse();
    } catch {
      // stdout already closed
    }
  });

  initHighlighter()
    .then(() => {
      inkInstance = renderApp();
    })
    .catch((err) => {
      console.error(`[${options.productName}] Failed to initialize syntax highlighter:`, errorMessage(err));
      process.exit(1);
    });

  // The process stays alive via the ink renderer; it exits through the
  // adapter's `exit` callback. Nothing further to await here.
}
