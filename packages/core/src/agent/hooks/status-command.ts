/**
 * `/hooks` — what is configured, what ran, and what broke.
 *
 * An extension command rather than a core builtin: the hooks surface owns its own vocabulary, so it
 * registers the command it wants instead of adding a name to `BUILTIN_COMMAND_CATALOG` that only this
 * extension answers. The output is a plain string, so every host renders it without a new channel.
 *
 * The empty state is a feature: it prints the smallest working file, because "I configured hooks and
 * nothing happens" is the first thing a new user hits.
 */

import { formatHookStat } from "./run-stats.js";

import type { HooksConfig } from "./config.js";
import type { HookRunStat } from "./run-stats.js";
import type { HookEvent } from "./types.js";
import type { ExtensionContext } from "../extension/types.js";

const STARTER_FILE = `{
  "version": 1,
  "hooks": [
    {\n      "event": "tool:after",\n      "tools": ["edit_file", "write_file"],\n      "paths": "\\\\.(ts|tsx|js|jsx)$",\n      "command": "cd \\"$CODENT_CWD\\" && npx prettier --write \\"$CODENT_FILE\\"",\n      "inject": "result"\n    }
  ]
}`;

/** `codent-hooks`' own command: list entries with their run status. */
export function registerHooksCommand(
  ctx: ExtensionContext,
  deps: { config: HooksConfig; stats: { snapshot(): HookRunStat[] } }
): void {
  ctx.registerCommand({
    name: "hooks",
    description: "List configured hooks (.agents/hooks.json) with their run status and any load problem.",
    execute: async () => renderHooksStatus(deps.config, deps.stats.snapshot()),
  });
}

/** The rendered table. Exported for the validator and for a host that wants the same text elsewhere. */
export function renderHooksStatus(config: HooksConfig, stats: HookRunStat[]): string {
  const lines: string[] = [];

  if (config.hooks.length === 0) {
    lines.push("No hooks configured.");
    lines.push("");
    if (config.problems.length > 0) {
      lines.push("Problems found (the file exists but nothing usable loaded):");
      for (const problem of config.problems) lines.push(`  - ${problem}`);
      lines.push("");
    }
    lines.push("Create .agents/hooks.json (or ~/.codent/hooks.json for every workspace):");
    lines.push("");
    lines.push(STARTER_FILE);
    lines.push("");
    lines.push("Full reference: docs/hooks.md");
    return lines.join("\n");
  }

  // Match by source + index, not event+command: two entries may legitimately share a command.
  const byKey = new Map(stats.map((stat) => [`${stat.source}\u0000${stat.index}`, stat]));
  lines.push(
    `Hooks: ${config.hooks.length} entr${config.hooks.length === 1 ? "y" : "ies"}` +
      (config.sources.length > 0 ? ` from ${config.sources.join(", ")}` : "")
  );
  // Configured-but-never-run entries are the interesting half: they are present in the file and
  // silently match nothing, which used to be invisible.
  for (const hook of config.hooks) {
    const key = `${hook.source}\u0000${hook.index}`;
    const stat = byKey.get(key) ?? {
      source: hook.source,
      index: hook.index,
      event: hook.entry.event as HookEvent,
      command: hook.entry.command,
      runs: 0,
      failures: 0,
      totalMs: 0,
    };
    lines.push(`  ${formatHookStat(stat)}`);
  }

  if (config.problems.length > 0) {
    lines.push("");
    lines.push("Problems found (these entries were skipped):");
    for (const problem of config.problems) lines.push(`  - ${problem}`);
  }
  return lines.join("\n");
}
