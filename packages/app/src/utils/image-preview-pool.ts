/**
 * Shared request/cache machinery for the workspace image previews.
 *
 * Both preview paths (text rows and native PNG) have the same three failure modes: a pan/zoom
 * gesture starts a request that is obsolete before it finishes, a folder is browsed faster than the
 * host can decode, and a cache clear races a late result. This pool owns all three so the two
 * caches only define their key, size accounting and decode call:
 *
 *  - identical in-flight keys share one task (callers subscribe to the same result);
 *  - a caller's `AbortSignal` cancels its wait immediately, and when the last subscriber aborts the
 *    shared task's controller is aborted too (cancelling a remote HTTP upload);
 *  - only `maxConcurrent` tasks run at once and at most `maxPending` distinct tasks may be queued;
 *  - settled values (including `null` failures) live in a byte- and entry-bounded LRU, and a clear
 *    aborts pending work and bumps a generation so late completions cannot repopulate the cache.
 */

export interface ImagePreviewPoolOptions<T> {
  maxEntries: number;
  maxBytes: number;
  maxConcurrent: number;
  maxPending: number;
  /** Approximate retained bytes of a cached value; `null` costs nothing. */
  sizeOf: (value: T | null) => number;
}

export interface ImagePreviewPool<T> {
  load(
    key: string,
    signal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T | null>
  ): Promise<T | null>;
  /** Current clear generation; capture before async pre-work and compare before loading. */
  generation(): number;
  clear(): void;
}

interface CacheEntry<T> {
  value: T | null;
  bytes: number;
}

interface PendingEntry<T> {
  promise: Promise<T | null>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
}

interface SlotWaiter {
  grant: () => void;
}

export function createImagePreviewPool<T>(options: ImagePreviewPoolOptions<T>): ImagePreviewPool<T> {
  const { maxEntries, maxBytes, maxConcurrent, maxPending, sizeOf } = options;
  const cache = new Map<string, CacheEntry<T>>();
  const pending = new Map<string, PendingEntry<T>>();
  const slotWaiters: SlotWaiter[] = [];
  let active = 0;
  let cachedBytes = 0;
  let generation = 0;

  function releaseSlot(): void {
    const next = slotWaiters.shift();
    if (next) next.grant();
    else active--;
  }

  function acquireSlot(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (active < maxConcurrent && slotWaiters.length === 0) {
      active++;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      let waiter: SlotWaiter | null = null;
      const onAbort = (): void => {
        const index = waiter ? slotWaiters.indexOf(waiter) : -1;
        if (index >= 0) slotWaiters.splice(index, 1);
        resolve(false);
      };
      waiter = {
        grant: () => {
          signal.removeEventListener("abort", onAbort);
          resolve(true);
        },
      };
      signal.addEventListener("abort", onAbort, { once: true });
      slotWaiters.push(waiter);
    });
  }

  function readCache(key: string): { hit: true; value: T | null } | { hit: false } {
    const entry = cache.get(key);
    if (!entry) return { hit: false };
    cache.delete(key);
    cache.set(key, entry);
    return { hit: true, value: entry.value };
  }

  function writeCache(key: string, value: T | null): T | null {
    const bytes = value === null ? 0 : Math.max(0, sizeOf(value));
    const previous = cache.get(key);
    if (previous) cachedBytes -= previous.bytes;
    cache.delete(key);
    // A single value larger than the whole cache budget cannot stay; keep its failure form so the
    // next render does not repeat the same oversized upload/decode.
    const storedValue = bytes > maxBytes ? null : value;
    const storedBytes = storedValue === null ? 0 : bytes;
    cache.set(key, { value: storedValue, bytes: storedBytes });
    cachedBytes += storedBytes;
    while (cache.size > maxEntries || cachedBytes > maxBytes) {
      if (!evictOldest()) break;
    }
    return storedValue;
  }

  function evictOldest(): boolean {
    const oldest = cache.entries().next();
    if (oldest.done) return false;
    cachedBytes -= oldest.value[1].bytes;
    cache.delete(oldest.value[0]);
    return true;
  }

  function subscribe(key: string, entry: PendingEntry<T>, signal: AbortSignal | undefined): Promise<T | null> {
    if (signal?.aborted) return Promise.resolve(null);
    entry.waiters++;
    return new Promise<T | null>((resolve) => {
      let settled = false;
      const finish = (value: T | null): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onCallerAbort);
        entry.controller.signal.removeEventListener("abort", onSharedAbort);
        resolve(value);
      };
      const onCallerAbort = (): void => {
        entry.waiters--;
        if (entry.waiters <= 0 && !entry.settled) {
          entry.settled = true;
          entry.controller.abort();
          if (pending.get(key) === entry) pending.delete(key);
        }
        finish(null);
      };
      const onSharedAbort = (): void => {
        finish(null);
      };
      signal?.addEventListener("abort", onCallerAbort, { once: true });
      entry.controller.signal.addEventListener("abort", onSharedAbort, { once: true });
      entry.promise.then(
        (value) => finish(value),
        () => finish(null)
      );
    });
  }

  async function execute(
    key: string,
    entry: PendingEntry<T>,
    requestGeneration: number,
    run: (signal: AbortSignal) => Promise<T | null>
  ): Promise<T | null> {
    const signal = entry.controller.signal;
    const hasSlot = await acquireSlot(signal);
    if (!hasSlot) {
      entry.settled = true;
      if (pending.get(key) === entry) pending.delete(key);
      return null;
    }
    try {
      if (signal.aborted || requestGeneration !== generation) return null;
      const value = await run(signal);
      if (signal.aborted || requestGeneration !== generation) return null;
      return writeCache(key, value);
    } catch {
      if (signal.aborted || requestGeneration !== generation) return null;
      writeCache(key, null);
      return null;
    } finally {
      entry.settled = true;
      if (pending.get(key) === entry) pending.delete(key);
      releaseSlot();
    }
  }

  return {
    load(key, signal, run) {
      if (signal?.aborted) return Promise.resolve(null);
      const cached = readCache(key);
      if (cached.hit) return Promise.resolve(cached.value);

      const existing = pending.get(key);
      if (existing) return subscribe(key, existing, signal);
      if (pending.size >= maxPending) return Promise.resolve(null);

      const requestGeneration = generation;
      const entry: PendingEntry<T> = {
        promise: Promise.resolve(null),
        controller: new AbortController(),
        waiters: 0,
        settled: false,
      };
      entry.promise = execute(key, entry, requestGeneration, run);
      pending.set(key, entry);
      return subscribe(key, entry, signal);
    },

    generation() {
      return generation;
    },

    clear() {
      generation++;
      cache.clear();
      cachedBytes = 0;
      for (const entry of pending.values()) {
        if (!entry.settled) entry.controller.abort();
        entry.settled = true;
      }
      pending.clear();
    },
  };
}
