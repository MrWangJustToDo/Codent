/**
 * Bridge extension-registered slash commands into the app registry via Session.dispatch.
 */

import { clearExtensionCommands, registerExtensionCommand } from "./registry.js";

import type { Command, CommandOption, CommandOptionResolver } from "./types.js";
import type { AgentSession } from "@codent/core";

/** Split `/cmd a b` args string into argv for extension handlers. */
export function splitExtensionCommandArgs(args: string): string[] {
  const trimmed = args.trim();
  return trimmed ? trimmed.split(/\s+/) : [];
}

/**
 * One level of an extension command's option menu, resolved through the session.
 *
 * `path` is the chain of values the user already picked (empty at the root), which is exactly what
 * the extension's `getOptions(args)` expects — so a nested level needs no extra protocol: the same
 * dispatch is re-issued with the path as args. Rows that declare `submenu` get this resolver, which
 * is how `/lsp` → restart → `<language>` works without the option payload carrying the deeper list.
 */
function extensionOptionsResolver(session: AgentSession, name: string): CommandOptionResolver {
  return async (_ctx, path) => {
    const result = await session.dispatch({
      type: "extension.getCommandOptions",
      name,
      args: path ? [...path] : [],
    });
    if (!result.ok) return [];
    const options = result.data?.options ?? [];
    return options.map((o) => {
      const option: CommandOption = { label: o.label, value: o.value, description: o.description };
      // A row with more behind it opens a level instead of acting. Everything else is a leaf —
      // editable after selection (the command's `insertOnSelect` default) unless the extension says
      // the row is a complete action.
      if (o.submenu) option.getOptions = extensionOptionsResolver(session, name);
      else if (o.runOnSelect) option.runOnSelect = true;
      return option;
    });
  };
}

function extensionSlashCommand(
  session: AgentSession,
  command: { name: string; description: string; hasOptions: boolean }
): Command {
  const { name, description, hasOptions } = command;
  const slash: Command = {
    name,
    description,
    usage: `/${name}`,
    execute: async (args) => {
      const result = await session.dispatch({
        type: "extension.invokeCommand",
        name,
        args: splitExtensionCommandArgs(args),
      });
      if (!result.ok) return { ok: false, error: result.error };
      const message = result.data?.message;
      return message ? { ok: true, message } : { ok: true };
    },
  };

  // Only commands that expose secondary-menu options (e.g. /skill <name>,
  // /memory <name>, /lsp <action>) get a browseable options menu. Pure-display
  // commands (e.g. /mcp) have no secondary menu and run on submit.
  if (hasOptions) {
    slash.usage = `/${name} [option]`;
    // Extensions may expose browseable secondary-menu options (e.g. /skill <name>,
    // /memory <name>) fetched via dispatch — mirrors built-in /resume's getOptions.
    slash.allowCustomInput = true;
    // Selecting an option fills `/cmd <option> ` so the user can append follow-up
    // text (e.g. /skill <name> + instructions) before sending. Extension commands
    // are content-loading by nature (skill/memory bodies), so a follow-up prompt
    // is the common intent — unlike /resume which acts immediately on selection.
    slash.insertOnSelect = true;
    slash.getOptions = extensionOptionsResolver(session, name);
  }

  return slash;
}

/**
 * Replace extension slash commands from the Session extensions snapshot.
 *
 * Reads `commands` (the live registration per name), not `extensions[].commands`: the latter is
 * every extension's own claim, so a shadowed name was registered twice — the second `register`
 * warned and dropped it, leaving the panel saying "registered" for a command the user cannot run.
 */
export function syncExtensionCommands(session: AgentSession): void {
  clearExtensionCommands();
  for (const entry of session.getSnapshot().extensions.commands) {
    registerExtensionCommand(
      extensionSlashCommand(session, {
        ...entry,
        description: entry.description || `Extension command /${entry.name}`,
      })
    );
  }
}
