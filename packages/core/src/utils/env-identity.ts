/**
 * Process-local identity for a CoreEnv / runtime object.
 *
 * `rootPath` alone is not unique across runtimes (a remote env and a local env can both answer
 * `/workspace`), so process-level memos and guards that must separate runtimes key by this id.
 * WeakMap so the identity disappears with the env it describes.
 */

const envIds = new WeakMap<object, number>();
let nextEnvId = 0;

export function envIdentity(env: object): number {
  let id = envIds.get(env);
  if (id === undefined) {
    id = ++nextEnvId;
    envIds.set(env, id);
  }
  return id;
}
