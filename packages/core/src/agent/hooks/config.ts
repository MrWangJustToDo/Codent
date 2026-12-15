/**
 * Loading `.agents/hooks.json` (and the user-level override) through the workspace's own `CoreEnv`.
 *
 * Two invariants this file owns:
 *
 * 1. **Every read goes through `env.fs`.** `--remote-env` / `--remote-session` put the workspace on
 *    another machine; a `node:fs` read would make hooks silently vanish exactly in the setups where
 *    the config is most useful.
 * 2. **A broken entry is reported, not fatal.** One typo in one entry must not disable the rest of
 *    the file (and a malformed file must not prevent the agent from starting at all), so problems
 *    accumulate into a list the extension logs once.
 */

import { defaultPath } from "../../env";
import { FileError } from "../../env/types.js";
import { errorMessage } from "../../utils/errors.js";
import { AGENT_DATA_DIR } from "../../utils/workspace-paths.js";

import { describeHookProblems, hookEntrySchema, hooksFileEnvelopeSchema } from "./types.js";

import type { ResolvedHook } from "./payload.js";
import type { HookEntry } from "./types.js";
import type { CoreEnv } from "../../env";

/** Project-level file, relative to the workspace root. */
export const PROJECT_HOOKS_PATH = `${AGENT_DATA_DIR}/hooks.json`;

/** User-level file, relative to the home directory. Loaded BEFORE the project file; entries accumulate. */
export const USER_HOOKS_PATH = ".codent/hooks.json";

/** The loaded configuration plus everything wrong with it. */
export interface HooksConfig {
  hooks: ResolvedHook[];
  problems: string[];
  /** Files that existed and contributed entries, in precedence order. */
  sources: string[];
}

/** Where to look, in precedence order (later wins on nothing — entries accumulate). */
export interface HooksConfigSources {
  rootPath: string;
  /** Home directory, when the host can resolve one. */
  homedir?: string;
  /** Extra file from host config (`hooks.path`); loaded last so it can add to the workspace's set. */
  extraPath?: string;
}

/**
 * Read one file and turn it into resolved entries.
 *
 * A missing file is normal (most workspaces have none) and produces no problem line: reporting it
 * would train the user to ignore the report, which is where the real errors would then hide.
 */
async function loadFile(
  env: CoreEnv,
  filePath: string,
  source: string,
  into: { hooks: ResolvedHook[]; problems: string[]; sources: string[] }
): Promise<void> {
  let raw: string;
  try {
    raw = await env.fs.readFile(filePath);
  } catch (error) {
    // "Missing" is normal (most workspaces have none) and must stay silent: reporting it would train
    // the user to ignore the list, which is where the real errors hide. Hosts differ on the shape of
    // that error — a remote `CoreEnv` maps it to `FileError("not_found")`, while the Node fs lets the
    // raw `ENOENT` through — so both spellings are recognized.
    if (error instanceof FileError && error.code === "not_found") return;
    if ((error as { code?: unknown }).code === "ENOENT") return;
    into.problems.push(`${source}: cannot read (${errorMessage(error)})`);
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    into.problems.push(`${source}: invalid JSON (${errorMessage(error)})`);
    return;
  }

  const envelope = hooksFileEnvelopeSchema.safeParse(parsed);
  if (!envelope.success) {
    for (const issue of envelope.error.issues) {
      into.problems.push(`${source}: ${issue.path.join(".") || "<root>"}: ${issue.message}`);
    }
    return;
  }

  let accepted = 0;
  envelope.data.hooks.forEach((rawEntry, index) => {
    // Per-entry parse: one bad entry is dropped and reported, the rest of the file still loads.
    const entry = hookEntrySchema.safeParse(rawEntry);
    if (!entry.success) {
      for (const issue of entry.error.issues) {
        into.problems.push(`${source}: hooks[${index}]: ${issue.message}`);
      }
      return;
    }
    const problems = describeHookProblems(entry.data, index);
    if (problems.length > 0) {
      into.problems.push(...problems.map((problem) => `${source}: ${problem}`));
      return;
    }
    into.hooks.push(resolveHook(entry.data, source, into.hooks.length));
    accepted += 1;
  });
  if (accepted > 0) into.sources.push(source);
}

/** Compile an entry's matchers once, so dispatch never builds a `RegExp` on the critical path. */
export function resolveHook(entry: HookEntry, source: string, index: number): ResolvedHook {
  return {
    entry,
    source,
    index,
    tools: entry.tools,
    pathRegex: entry.paths === undefined ? undefined : new RegExp(entry.paths),
    commandRegex: entry.commands === undefined ? undefined : new RegExp(entry.commands),
  };
}

/**
 * Load every layer, user first.
 *
 * The project file is loaded after the user file so its entries run later — an ordering a user can
 * rely on when a workspace hook needs to see what the personal one already did, or when a gate in
 * the project file must be the last word before a call runs.
 */
export async function loadHooksConfig(env: CoreEnv, sources: HooksConfigSources): Promise<HooksConfig> {
  const into: HooksConfig = { hooks: [], problems: [], sources: [] };

  const resolved = env.path ?? defaultPath;

  if (sources.homedir) {
    await loadFile(env, resolved.join(sources.homedir, USER_HOOKS_PATH), USER_HOOKS_PATH, into);
  }
  await loadFile(env, resolved.join(sources.rootPath, PROJECT_HOOKS_PATH), PROJECT_HOOKS_PATH, into);
  if (sources.extraPath) {
    // `~` / `~/...` is expanded here because `path.resolve` leaves it as a literal directory name,
    // so `hooks: { path: "~/.codent/hooks.json" }` would otherwise look under `<root>/~/...`.
    const isTilde = sources.extraPath === "~" || sources.extraPath.startsWith("~/");
    const extra =
      isTilde && sources.homedir
        ? resolved.join(sources.homedir, sources.extraPath.replace(/^~\/?/, ""))
        : resolved.resolve(sources.rootPath, sources.extraPath);
    await loadFile(env, extra, sources.extraPath, into);
  }

  return into;
}

/** The entries that hook a given point, in dispatch order. */
export function hooksFor(config: HooksConfig, event: HookEntry["event"]): ResolvedHook[] {
  return config.hooks.filter((hook) => hook.entry.event === event);
}
