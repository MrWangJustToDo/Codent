/**
 * {@link ExtensionEventBus} backed by the unified {@link AgentEventBus}.
 *
 * Interception (async, ordered, shared mutable event, cancel short-circuit) is delegated
 * to the unified bus's `intercept` mode; hook names are unchanged. Kept in its own module
 * because it is a pure adapter: it owns the handler→disposer map and nothing else about
 * the extension runner.
 */

import type { AgentEventBus } from "../agent-event-bus";
import type { DispatchRank } from "../dispatch-order.js";
import type { EventInterceptor, ExtensionEventBus, InterceptableEvent } from "./types.js";

export class BusExtensionEventBus implements ExtensionEventBus {
  /**
   * Disposer per (type, handler).
   *
   * Keyed by handler alone, `off(typeB, h)` after `on(typeA, h)` removed typeA's registration and
   * left typeB's live — and the per-dispatch wrapper the runner memoizes made that collision the
   * normal case rather than a corner one.
   */
  private readonly disposers = new Map<string, Map<EventInterceptor<InterceptableEvent>, () => void>>();

  constructor(private readonly bus: AgentEventBus) {}

  async intercept<T extends InterceptableEvent>(event: T): Promise<T["defaultReturn"] | undefined> {
    return this.bus.intercept(event);
  }

  hasInterceptors(type: string): boolean {
    return this.bus.hasInterceptors(type);
  }

  on<T extends InterceptableEvent>(type: string, handler: EventInterceptor<T>, rank?: DispatchRank): () => void {
    const key = handler as EventInterceptor<InterceptableEvent>;
    // Idempotent per (type, handler). A second registration for the SAME function used to add a
    // second interceptor to the bus while this map kept only the newest disposer, so `off()` (and
    // a host's disable path) removed one copy and the other kept running every dispatch — "off
    // succeeded but the handler still fires, twice". Re-registering is a no-op that hands back the
    // live disposer.
    const existing = this.disposers.get(type)?.get(key);
    if (existing) return existing;
    const rawUnsub = this.bus.onIntercept(type, handler, rank);
    let active = true;
    const dispose = () => {
      if (!active) return;
      active = false;
      const current = this.disposers.get(type);
      if (current?.get(key) === dispose) current.delete(key);
      if (current?.size === 0) this.disposers.delete(type);
      rawUnsub();
    };
    const byHandler = this.disposers.get(type) ?? new Map();
    byHandler.set(key, dispose);
    this.disposers.set(type, byHandler);
    return dispose;
  }

  off<T extends InterceptableEvent>(type: string, handler: EventInterceptor<T>): (() => void) | undefined {
    const key = handler as EventInterceptor<InterceptableEvent>;
    const dispose = this.disposers.get(type)?.get(key);
    if (!dispose) return undefined;
    // The stored disposer owns the map cleanup + the underlying bus unsub. Calling it here keeps a
    // second `off` idempotent, and the caller can remove this exact disposer from its registration
    // ledger (returning the raw `onIntercept` disposer used to leave a stale map entry behind).
    dispose();
    return dispose;
  }
}
