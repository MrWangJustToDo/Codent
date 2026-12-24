/**
 * Workspace-relative names for the agent's own runtime data.
 *
 * `.agents/` holds sessions, agent logs, media, cache, job logs, memory, plans and config — state
 * the agent produces, never source it should read as code. It is gitignored in every workspace, but
 * a search must not *depend* on that (a non-git workspace has no ignore file), so the name is
 * spelled once here and derived from everywhere: the persistence/media/memory/jobs/config path
 * constants, the search exclusion policy, and the model-facing text that names one of those paths.
 *
 * Lives under `utils/` because every layer owns a piece of that directory — `managers` (skills),
 * `models` (`config/models.json`), `provider` (models.dev cache), `agent` (the rest) — and `utils`
 * is the one layer all of them may import.
 */

/** Runtime data root, relative to the workspace root. */
export const AGENT_DATA_DIR = ".agents";

/** Generated/derived cache root under {@link AGENT_DATA_DIR} (safe to delete). */
export const AGENT_CACHE_DIR = `${AGENT_DATA_DIR}/cache`;

/** Fixed `.agents/` layout paths — one source for every domain that reads/writes them. */
export const SESSION_DIR = `${AGENT_DATA_DIR}/sessions`;
export const AGENT_LOG_DIR = `${AGENT_DATA_DIR}/logs`;
export const MEDIA_DIR = `${AGENT_DATA_DIR}/media`;
export const MODELS_CONFIG_DIR = `${AGENT_DATA_DIR}/config`;
export const MODELS_CONFIG_FILE = "models.json";
export const MODELS_CONFIG_PATH = `${MODELS_CONFIG_DIR}/${MODELS_CONFIG_FILE}`;
export const TOOL_OUTPUT_CACHE_DIR = `${AGENT_CACHE_DIR}/tool-output`;
export const COMMAND_JOB_CACHE_DIR = `${AGENT_CACHE_DIR}/command-jobs`;

/**
 * Per-execution hook payload files (`<ts>-<index>-<rand>.json`).
 *
 * Written for every hook run and deleted in the normal path, so this is a THIRD cache — one that a
 * crash or a failed `remove` leaves behind. It lives here, next to the other cache names, so the
 * retention table (`agent/tools/shared/cache/workspace-cache.ts`) can name the same directory the
 * writer uses instead of spelling it twice.
 */
export const HOOK_PAYLOAD_CACHE_DIR = `${AGENT_CACHE_DIR}/hooks`;
