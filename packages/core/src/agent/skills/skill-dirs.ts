/**
 * Default skill directories to load, tagged with the source they are attributed to.
 *
 * Load order (first loaded wins for duplicate skill names):
 * 1. Environment variable paths (AGENT_SKILL_DIRS, comma-separated) — `user`
 * 2. User home directory: ~/.agents/skills — `user`
 * 3. Current project directory: .agents/skills — `project`
 *
 * Built-ins are registered **after** these (see `agent-factory.ts`), so they have the
 * lowest priority and a same-named user/project skill always wins.
 *
 * Lives in the skills domain (not `AgentManager`): this is skill discovery policy, independent of
 * the manager's agent registry/lifecycle responsibilities.
 */

import { getEnv } from "../../env";
import { AGENT_DATA_DIR } from "../../utils/workspace-paths.js";

import type { SkillDirectory } from "./skill-registry.js";
import type { ResolvedCoreEnv } from "../../env";

/** Environment variable for additional skill directories (comma-separated paths). */
const SKILL_DIRS_ENV_VAR = "AGENT_SKILL_DIRS";

/** @returns Array of tagged skill directories (absolute or relative). */
export async function getDefaultSkillDirs(env?: ResolvedCoreEnv): Promise<SkillDirectory[]> {
  const e = env ?? getEnv();
  const dirs: SkillDirectory[] = [];

  const runEnv = await e.getEnv();
  const envDirs = runEnv[SKILL_DIRS_ENV_VAR];
  if (envDirs) {
    const parsedDirs = envDirs
      .split(",")
      .map((d) => d.trim())
      .filter((d) => d.length > 0);
    dirs.push(...parsedDirs.map((path) => ({ path, source: "user" as const })));
  }

  const userSkillDir = e.path.join(await e.homedir(), AGENT_DATA_DIR, "skills");
  dirs.push({ path: userSkillDir, source: "user" });
  dirs.push({ path: `${AGENT_DATA_DIR}/skills`, source: "project" });

  return dirs;
}
