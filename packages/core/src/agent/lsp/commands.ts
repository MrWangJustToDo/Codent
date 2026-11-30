import { errorMessage } from "../../utils/errors.js";

import { EXT_TO_LANGUAGE } from "./language-map.js";

import type { LspManager } from "./lsp-manager.js";
import type { ExtensionCommandOption, ExtensionContext } from "../extension/types.js";

export interface LspCommandDeps {
  ctx: ExtensionContext;
  getManager: () => LspManager;
}

/** Server status report — the default action (`/lsp`), also reachable as `/lsp status`. */
function statusReport(manager: LspManager): string {
  const statuses = manager.getStatus();
  if (statuses.length === 0) return "No LSP servers configured.";

  const lines = statuses.map((s) => {
    let icon = "⚪";
    if (s.running) icon = "🟢";
    else if (s.available === false) icon = "🔴";
    const diags = s.diagnosticsCount > 0 ? ` (${s.diagnosticsCount} diagnostics)` : "";
    const hint = s.available === false ? ` — ${s.unavailableReason ?? `'${s.command}' not found on PATH`}` : "";
    return `${icon} ${s.languageId}: ${s.command}${diags}${hint}`;
  });

  // Languages with an extension mapping but no configured server.
  const configured = new Set(statuses.map((s) => s.languageId));
  const mappedOnly = [...new Set(Object.values(EXT_TO_LANGUAGE))].filter((lang) => !configured.has(lang)).sort();
  if (mappedOnly.length > 0) {
    lines.push("");
    lines.push("🔵 Mapped languages without a server (add to .lsp.json `servers` to enable):");
    lines.push(`   ${mappedOnly.join(", ")}`);
  }

  lines.push("");
  lines.push("Legend: 🟢 running · ⚪ configured but idle · 🔴 command not found · 🔵 mapped-only (no server)");
  return lines.join("\n");
}

/** Restart the server for one language (the language arrives as the action's argument). */
async function restartServer(manager: LspManager, languageArgument: string | undefined): Promise<string> {
  const languageId = languageArgument?.trim().toLowerCase();
  if (!languageId) {
    const running = manager.getStatus().filter((s) => s.running);
    const langs = running.map((s) => s.languageId).join(", ");
    return running.length
      ? `Running servers: ${langs}\n\nUsage: /lsp restart <language>`
      : "No LSP servers are running.\n\nUsage: /lsp restart <language>";
  }
  try {
    await manager.restartServer(languageId);
    return `${languageId} server restarted successfully.`;
  } catch (err) {
    return `Failed to restart ${languageId}: ${errorMessage(err)}`;
  }
}

/** Point one language at a server command (append-only: written to `.lsp.json`). */
function configureServer(manager: LspManager, args: string[]): string {
  if (args.length < 2) {
    return "Usage: /lsp config <language> <command> [args...]\nExample: /lsp config python pylsp";
  }
  const [languageId, command, ...serverArgs] = args;
  manager.setServerConfig(languageId, { command, args: serverArgs });
  return `Configured LSP for ${languageId}: ${command} ${serverArgs.join(" ")}`;
}

const USAGE = [
  "Usage:",
  "  /lsp                                         show server status",
  "  /lsp restart <language>                      restart one server",
  "  /lsp config <language> <command> [args...]   configure a server",
].join("\n");

export function registerLspCommands({ ctx, getManager }: LspCommandDeps): void {
  /**
   * One `/lsp` command, three actions behind it.
   *
   * They used to be three registered commands (`/lsp`, `/lsp-restart`, `/lsp-config`), which put
   * three rows in the dropdown for one subject — the same `LspManager` — and would have added a
   * fourth row for a fourth verb. The action is the command's first argument now, and the menu is
   * the same command walked one level deeper: Enter on `/lsp` confirms it and shows the three actions
   * (nothing runs yet), then the language list that action needs comes one level below, obtained by
   * re-querying `getOptions` with the chosen path (the `submenu` mark on a row is all a host needs to
   * open that level).
   */
  ctx.registerCommand({
    name: "lsp",
    description: "LSP servers: status by default; /lsp restart <language>; /lsp config <language> <command> [args...]",
    getOptions: (args): ExtensionCommandOption[] => {
      const [action] = args;
      const statuses = getManager().getStatus();

      if (action === "restart") {
        // Every configured language, whatever its state — restarting a failed or idle server is the
        // point. `description` is the command, so the row says which binary it would relaunch, and
        // `runOnSelect` because a restart needs nothing typed after the language.
        return statuses.map((s) => ({
          label: s.languageId,
          value: s.languageId,
          description: s.command,
          runOnSelect: true,
        }));
      }
      if (action === "config") {
        // Every language the extension can map plus any already configured one; picking fills
        // `/lsp config <lang> ` and the user then types the server command — so these rows are NOT
        // `runOnSelect`: the language alone is a prefix for the action, not the action.
        const langs = new Set(Object.values(EXT_TO_LANGUAGE));
        for (const s of statuses) langs.add(s.languageId);
        return [...langs].sort().map((lang) => ({
          label: lang,
          value: lang,
          description: "Configure an LSP server",
        }));
      }

      // Root level. `restart` only advertises a submenu when there is something to pick: an empty
      // level is indistinguishable from a broken one, and with no server configured the row is a
      // leaf that explains itself when run.
      return [
        { label: "status", value: "status", description: "Show LSP server status", runOnSelect: true },
        {
          label: "restart",
          value: "restart",
          description: "Restart an LSP server",
          ...(statuses.length > 0 ? { submenu: true } : {}),
        },
        { label: "config", value: "config", description: "Configure an LSP server", submenu: true },
      ];
    },
    execute: async (args) => {
      const [action, ...rest] = args;
      switch (action) {
        case undefined:
        case "status":
          return statusReport(getManager());
        case "restart":
          return restartServer(getManager(), rest[0]);
        case "config":
          return configureServer(getManager(), rest);
        default:
          return `Unknown subcommand '${action}'.\n\n${USAGE}`;
      }
    },
  });
}
