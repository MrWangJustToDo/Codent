/**
 * Serialize async operations by string key within one process.
 *
 * Config writes and image-model settings updates each used to carry their own
 * `Map<string, Promise<unknown>>` with copy-pasted chain/cleanup logic. Each caller now owns a
 * serializer instance (so unrelated key spaces never block each other) while the queue mechanics
 * live in one place.
 */
export interface KeyedSerializer {
  /** Run `operation` after any in-flight operation for `key`; a failed predecessor does not block it. */
  run<T>(key: string, operation: () => Promise<T>): Promise<T>;
}

export function createKeyedSerializer(): KeyedSerializer {
  const pending = new Map<string, Promise<unknown>>();
  return {
    run<T>(key: string, operation: () => Promise<T>): Promise<T> {
      const previous = pending.get(key);
      const current = (async () => {
        await previous?.catch(() => undefined);
        return operation();
      })();
      pending.set(key, current);
      return current.finally(() => {
        if (pending.get(key) === current) pending.delete(key);
      });
    },
  };
}
