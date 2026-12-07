import { useAgent, useConfig } from "@codent/app";
import { getEnv, hasCoreEnv, type AgentStatus } from "@codent/core";
import { useEffect } from "react";

// ============================================================================
// Terminal Title (OSC-0)
// ============================================================================
// Sets the terminal window title to `<workspace> · <app>` plus a status icon and
// suffix, and restores it when the session goes away. Shared by the development
// host and the self-contained release host.

const OSC_TITLE = "\x1b]0;";
const OSC_END = "\x07";

const DEFAULT_APP_NAME = "Codent";

const STATUS_ICON: Record<AgentStatus, string> = {
  idle: "●",
  running: "◉",
  completed: "✓",
  error: "✖",
  aborted: "○",
  waiting: "◐",
  awaiting_user: "◐",
  compacting: "⟳",
  thinking: "◐",
  responding: "◉",
};

const STATUS_SUFFIX: Record<AgentStatus, string> = {
  idle: "",
  running: "",
  completed: "",
  error: "",
  aborted: "",
  waiting: "",
  awaiting_user: "",
  compacting: "compacting",
  thinking: "thinking",
  responding: "",
};

/**
 * The workspace's display name, from the ambient registry.
 *
 * Guarded instead of trusting the registry: the title is also restored from an unmount cleanup, and
 * the exit sequence tears the runtime down (`CodentAgent.dispose` → `clearCoreEnv`) BEFORE the
 * renderer unmounts the UI. An unguarded `getEnv()` there throws "CoreEnv not registered" inside a
 * renderer hook — loud in development, silently swallowed in production — for a title write that has
 * no business failing an exit. Callers still capture this value while the runtime is alive, so the
 * empty-label branch is the seatbelt, not the plan.
 */
function workspaceLabel(): string {
  if (!hasCoreEnv()) return "";
  const root = getEnv().rootPath;
  if (!root) return "";
  return root.split(/[\\/]/).filter(Boolean).pop() || "";
}

/** `<icon> <workspace> · <app> <status>` — empty parts drop out rather than leaving a stray separator. */
function titleText(label: string, appName: string, status?: AgentStatus): string {
  const base = label ? `${label} · ${appName}` : appName;
  if (!status) return base;
  const icon = STATUS_ICON[status];
  const suffix = STATUS_SUFFIX[status];
  return `${icon ? `${icon} ` : ""}${base}${suffix ? ` ${suffix}` : ""}`;
}

function writeTitle(title: string): void {
  process.stdout.write(`${OSC_TITLE}${title}${OSC_END}`);
}

function setTitle(label: string, appName: string, status: AgentStatus): void {
  writeTitle(titleText(label, appName, status));
}

function restoreTitle(label: string, appName: string): void {
  writeTitle(titleText(label, appName));
}

/** Live-updating terminal window title (OSC-0). */
export function TerminalTitle() {
  const session = useAgent((s) => s.session);
  // The window title carries the host's display name (see `AppConfig.productName`).
  const appName = useConfig((s) => s.config.productName) || DEFAULT_APP_NAME;

  useEffect(() => {
    if (!session) return;

    // Read the workspace label ONCE, while the runtime that owns it is still alive, and keep it for
    // the cleanup. The label cannot change under a mounted session (a different workspace is a
    // different runtime, hence a different session), and asking again on the way out asks a registry
    // that `dispose()` has already cleared.
    const label = workspaceLabel();

    setTitle(label, appName, session.getSnapshot().status);

    const unsub = session.subscribe(
      (event) => {
        if (event.channel === "state") setTitle(label, appName, event.payload.status);
      },
      { channels: ["state"] }
    );

    return () => {
      unsub();
      restoreTitle(label, appName);
    };
  }, [session, appName]);

  return null;
}
