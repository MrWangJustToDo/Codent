import { toPosixPath } from "./posix-path.js";

/**
 * Process-local identity for a CoreEnv / runtime object.
 *
 * `rootPath` alone is not unique across runtimes (a remote env and a local env can both answer
 * `/workspace`), so process-level memos and guards that must separate runtimes key by this id.
 * WeakMap so the identity disappears with the env it describes.
 */

/**
 * The raw env a resolved wrapper came from — the identity used by process-scoped teardown and
 * workspace-scoped tables. Lives in `utils/` so both `env` and `utils` can read the same symbol
 * without a layer cycle.
 */
export const CORE_ENV_SOURCE: unique symbol = Symbol("codent.coreEnv.source");

const envIds = new WeakMap<object, number>();
let nextEnvId = 0;

function envSource(env: object): object {
  const source = (env as Record<PropertyKey, unknown>)[CORE_ENV_SOURCE];
  return typeof source === "object" && source !== null ? source : env;
}

export function envIdentity(env: object): number {
  const source = envSource(env);
  let id = envIds.get(source);
  if (id === undefined) {
    id = ++nextEnvId;
    envIds.set(source, id);
  }
  return id;
}

/** The minimal env shape needed to decide whether two envs name one workspace. */
export interface WorkspaceIdentityEnv {
  rootPath?: string;
  remote?: boolean;
  remoteKey?: string;
}

/**
 * One workspace identity across process-wide tables (session locks, log sinks, config writes).
 *
 * Priority: a remote host's declared server key (`remoteKey`) first — two clients of one server
 * share the same filesystem and must share the sink/lock/ownership; otherwise the object identity
 * for a remote env (two servers may report `/workspace`), and `rootPath` for locals (the same disk
 * for every runtime with that root).
 */
export function workspaceIdentityKey(env: WorkspaceIdentityEnv): string {
  const root = toPosixPath(env.rootPath ?? "").replace(/\/+$/, "");
  if (env.remote === true) {
    const scope = env.remoteKey !== undefined ? `key:${env.remoteKey}` : `env:${envIdentity(env)}`;
    return `remote:${scope}\0${root}`;
  }
  return `local:${root}`;
}
