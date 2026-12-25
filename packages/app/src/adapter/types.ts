import type {
  AgentSession,
  AgentSessionHost,
  AgentToolConfig,
  ModelInfoOverride,
  ModelStyle,
  ResolveModelConfigInput,
} from "@codent/core";
import type { UIMessage } from "@tanstack/ai";
import type { ReactNode } from "react";

// ============================================================================
// App Configuration
// ============================================================================

export interface AppConfig {
  model: string;
  /** API style: OpenAI-compatible or Anthropic Messages */
  style: ModelStyle; /** API base URL (defaults per style when empty) */
  baseURL: string;
  apiKey: string;
  systemPrompt: string;
  /**
   * Positional CLI argument — sent as the first message once the session is ready.
   *
   * Consumed on send (`use-agent-input-controls.ts` clears it in the store), so "once" holds per
   * launch: an editor-handoff remount re-mounts the hook but sees an empty value, and a runtime
   * rebuild / `session.new` does not re-send it either. A new process re-initializes it from argv.
   */
  initialPrompt: string;
  maxIterations: number;
  /** Max concurrent `task` subagents under this agent (core default 4). */
  maxConcurrentTasks?: number;
  /**
   * Idle budget (ms) while a model response has a tool call waiting for its arguments; `0`
   * disables the guard. Core default 120 s. Tool execution and a slow first token are never timed.
   */
  streamStallTimeoutMs?: number;
  mcpConfigPath: string;
  /**
   * Extra extension directories (comma-separated on CLI as `--extension-dirs`).
   * Merged ahead of `.agents/extension` and `~/.agents/extension`.
   */
  extensionDirs: string[];
  continueSession: boolean;
  resumeSession: string;
  /**
   * Display name of the running host (`codent` for the dev CLI, `codent` for
   * the bundled release host). Purely cosmetic — it feeds the help screen, the
   * OSC-0 terminal title, and nothing else. Undefined falls back to `codent`.
   */
  productName?: string;
  /**
   * Whether this host carries the remote WORKSPACE planes (`--remote-env` / `--remote-session`).
   *
   * `bootstrapCliHost` derives it from the injected `@codent/server/client` factories, so the
   * bundled release host — which deliberately omits them — does not advertise flags that would only
   * exit(1). `undefined` means "unknown host" (extension / playground) and keeps the flags visible.
   *
   * `--remote-provider` is NOT covered: `createRemoteProvider` lives in core (global fetch only), so
   * it works in every host and is always shown.
   */
  remotePlanes?: boolean;
  /**
   * Whether this host serves the Agent Client Protocol over stdio (`codent acp`).
   *
   * The subcommand lives in the shared CLI shell, not in an injected factory, so
   * `bootstrapCliHost` sets it for every host that runs this shell. `undefined` means no.
   */
  acp?: boolean;
  /**
   * Optional remote CoreEnv (workspace) base URL (`--remote-env` / REMOTE_ENV).
   * When set, hosts register a remote CoreEnv instead of the local Node env.
   */
  remoteEnv?: string; /**
   * Optional remote model provider base URL (`--remote-provider` / REMOTE_PROVIDER).
   * Keys stay on the provider server; API key is not a local secret.
   */
  remoteProvider?: string;
  /**
   * Optional remote Agent Session base URL (`--remote-session` / REMOTE_SESSION).
   * When set, hosts may bind {@link AgentSession} via RemoteSessionClient.
   */
  remoteSession?: string;
  /** Values read from env before CLI/config overlays; used as the fallback when switching entries. */
  modelEnvFallback?: Partial<Pick<AppConfig, "model" | "style" | "baseURL" | "apiKey">>;
  /** Explicit model fields supplied on the CLI; omitted fields remain eligible for config/env fallback. */
  modelOverrides?: Partial<Pick<AppConfig, "model" | "style" | "baseURL" | "apiKey">>;
  /** Optional model metadata override (hosts may parse MODEL_* env vars). */
  modelInfo?: ResolveModelConfigInput["modelInfo"];
  /** Host-supplied fallback, evaluated only after choosing a direct model. */
  resolveEnvModelInfo?: (model: string, style: ModelStyle) => ResolveModelConfigInput["modelInfo"];
  /** Per-model metadata overrides from the active direct models.json entry. */
  modelInfoOverride?: ModelInfoOverride;
  /**
   * Explicit native hosted computer-tool capability from the active `models.json` entry.
   * `undefined` leaves the auto inference / host `modelInfo` value in charge.
   */
  supportsComputerUse?: boolean;
  /**
   * Whether any explicit model flag was passed. Used for remote-session's defer-to-server rule;
   * local models.json is always merged field-by-field with explicit flags above it.
   */
  modelExplicit?: boolean;
  /**
   * Server-resolved model (e.g. `--remote-session` defers model to the server's
   * `.env`). Display-only: kept out of the agent-chat effect deps so the
   * initialization-time update does not tear down the just-created session.
   */
  serverModel?: string;
  /**
   * How LLM credentials are resolved for this session.
   * `remote` = provider server holds keys; UI should not treat apiKey as a local secret.
   */
  providerMode?: "direct" | "remote";
  /** Explicit tool secrets / prefs (e.g. Brave websearch). Hosts parse env and pass here. */
  toolConfig?: AgentToolConfig;
}

// ============================================================================
// Command Result
// ============================================================================

export type CommandResult = { ok: true; message?: string; node?: ReactNode } | { ok: false; error: string };

// ============================================================================
// Initialization Result
// ============================================================================

export interface InitResult {
  /** Session catalog / factory for this process (or remote HTTP Host). */
  host: AgentSessionHost;
  /** Active AgentSession — UI control surface. */
  session: AgentSession;
  initialMessages?: UIMessage[];
}

// ============================================================================
// Clipboard
// ============================================================================

export const MAX_CLIPBOARD_IMAGE_BYTES = 10 * 1024 * 1024;

export interface ClipboardImageResult {
  data: string;
  mediaType: string;
}

// ============================================================================
// External editor
// ============================================================================

/** What a host editor is asked to open. */
export interface EditorTarget {
  /** Absolute path of the file to edit. */
  path: string;
  /** 1-based line to position the cursor on, when the caller knows one. */
  line?: number;
}

// ============================================================================
// Agent Adapter Interface
// ============================================================================

export interface AgentAdapter {
  initialize(config: AppConfig): Promise<InitResult>;
  destroy(): Promise<void>;
  /**
   * Leave the app.
   *
   * `report` is the exit summary the app captured from the live session — already the same lines
   * the painted `ExitSummary` row shows. A host prints it only when that row cannot reach the user:
   * the terminal hosts release (unmount) the renderer before exiting, and an alternate screen
   * discards whatever was painted into it, so those are the two cases where the host is the last
   * owner. A host that keeps its screen (extension, playground) ignores `report`.
   *
   * Placing it is the app's job, not the host's: the host has no idea where the frame ends (the
   * cursor left behind is the input caret, mid-frame), so printing from there overwrites the
   * frame's own tail. See `ExitSummary` and `exitWithSummary`.
   */
  exit(report?: readonly string[]): void;
  readClipboardImage?(): Promise<ClipboardImageResult | null>;
  /**
   * Open a workspace file in the terminal editor this host owns, suspending the UI until the
   * editor exits.
   *
   * Like `readClipboardImage`, this is a property of the *terminal*, not of the workspace: it is
   * optional because a host without a local process (browser extension, WebContainer playground)
   * has nothing to hand the terminal to. The workspace panel hides the action when it is absent.
   *
   * A host that implements it is responsible for the whole handoff — releasing the terminal,
   * starting the editor, and bringing the UI back — and for reporting failures through
   * `useEditorHandoff().setNotice(...)` rather than by writing to the terminal. Implementations
   * reject (with a user-readable reason) when the target cannot be opened here, e.g. a remote
   * workspace whose files are not on this machine.
   */
  openInEditor?(target: EditorTarget): Promise<void>;
}
