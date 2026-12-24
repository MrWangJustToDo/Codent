/**
 * Teardown primitives for one extension incarnation: flush, revoke-gate, artifact release,
 * `deactivate()` and the disable announcement.
 *
 * The incarnation object owns all in-flight progress (flush/teardown promises, deactivated flags,
 * revocation marker, gate), so joins are identity-checked against that object rather than looked up
 * through an id map.
 */

import { errorMessage, toError } from "../../utils/errors.js";

import { withCallbackTimeout } from "./callback-timeout.js";

import type { ExtensionIncarnation, ExtensionLifecycle } from "./extension-lifecycle.js";
import type { ExtensionContext, ExtensionInstance, ExtensionRegistrations, ExtensionTeardownHooks } from "./types.js";

export interface ExtensionTeardownHost {
  emitExtensionError(extensionId: string, phase: string, error: string): void;
  runHostCallback(label: string, run: () => void, extensionId?: string): void;
  onExtensionDisabled(extensionId: string, notice: string): void;
  onExtensionStateChanged(extensionId: string): void;
  unregisterArtifacts(extensionId: string, registrations: ExtensionRegistrations): void;
  clearUiOwner(extensionId: string): void;
  clearNotices(extensionId: string): void;
  setDisabledNotice(extensionId: string, notice: string): void;
}

export interface RevokeGate {
  promise: Promise<void>;
  release: () => void;
}

export interface TeardownOptions {
  deactivateAgain?: boolean;
}

export class ExtensionTeardown {
  constructor(
    private readonly host: ExtensionTeardownHost,
    private readonly callbackTimeoutMs: number,
    private readonly getLiveContext: (extensionId: string) => ExtensionContext | undefined
  ) {}

  /**
   * Open (or reuse) the gate fencing an external revoke. Its promise resolves when the owning revoke
   * has finished its flush + teardown (+ notices), so a late activation tail waits instead of running
   * a second teardown beside it.
   */
  openRevokeGate(incarnation: ExtensionIncarnation): RevokeGate {
    const existing = incarnation.revokeGate;
    if (existing) return { promise: existing.promise, release: () => {} };
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gate = { promise, release };
    incarnation.revokeGate = gate;
    return {
      promise,
      release: () => {
        if (incarnation.revokeGate !== gate) return;
        incarnation.revokeGate = undefined;
        release();
      },
    };
  }

  /** External revoke: fence, flush, then teardown one incarnation. */
  async runExternalRevoke(
    lifecycle: ExtensionLifecycle,
    incarnation: ExtensionIncarnation,
    hooks?: ExtensionTeardownHooks
  ): Promise<void> {
    const gate = this.openRevokeGate(incarnation);
    incarnation.revoked = true;
    try {
      await this.flushExtension(incarnation);
      await this.teardownIncarnation(lifecycle, incarnation, hooks);
    } finally {
      gate.release();
    }
  }

  /**
   * Publish a disable transition: flip the state, write the notice, clear the previous fault, and
   * tell the host + panel. Identity-guarded against a newer incarnation/instance owning the id.
   */
  announceDisabled(
    instance: ExtensionInstance,
    incarnation: ExtensionIncarnation,
    notice: string,
    disabledSectionNames?: readonly string[]
  ): void {
    const currentContext = this.getLiveContext(instance.api.id);
    if (currentContext !== undefined && currentContext !== incarnation.context) return;
    if (instance.context !== incarnation.context) return;
    instance.state = "inactive";
    instance.inactiveReason = undefined;
    this.host.clearNotices(instance.api.id);
    this.host.setDisabledNotice(instance.api.id, notice);
    if (disabledSectionNames) instance.disabledSections = [...disabledSectionNames];
    instance.error = undefined;
    this.host.runHostCallback(
      "onExtensionDisabled",
      () => this.host.onExtensionDisabled(instance.api.id, notice),
      instance.api.id
    );
    this.notifyStateChanged(instance.api.id);
  }

  /**
   * Release one incarnation's resources and artifacts. Does NOT flush: the external revoke / failure
   * paths own that step because flush must run while the context is still live.
   */
  async teardownIncarnation(
    lifecycle: ExtensionLifecycle,
    incarnation: ExtensionIncarnation,
    hooks?: ExtensionTeardownHooks,
    options: TeardownOptions = {}
  ): Promise<void> {
    incarnation.abort.abort();
    // Serialize per incarnation: a revoke that lands while the first teardown is still awaiting
    // `deactivate()` must join it, not start a second concurrent pass.
    const inFlight = incarnation.teardownInFlight;
    if (inFlight) {
      const superseded = lifecycle.instance.context !== incarnation.context;
      // The running pass revokes the lease synchronously and removes dispatch surfaces before its
      // in-flight flush settles; a joiner publishes its transition NOW rather than waiting for slow
      // `deactivate()`. A superseded incarnation must not announce its old disable over the new owner.
      if (!superseded) this.invokeRevokedHook(lifecycle.instance, incarnation, hooks);
      await inFlight;
      if (options.deactivateAgain === true && this.canReinvokeDeactivate(lifecycle, incarnation)) {
        // The in-flight pass already released this incarnation's ledger by identity; only the shared
        // `deactivate()` may still need the late-tail call. Reset the flag and run one tail pass.
        incarnation.deactivated = false;
        await this.teardownIncarnation(lifecycle, incarnation, hooks);
      }
      return;
    }
    const promise = this.runTeardownIncarnation(lifecycle, incarnation, hooks, options);
    incarnation.teardownInFlight = promise;
    const clear = (): void => {
      if (incarnation.teardownInFlight === promise) incarnation.teardownInFlight = undefined;
    };
    // Both arms clear the marker (a rejecting teardown still ends); `.then` rather than `.finally`
    // so the derived promise is not an unobserved rejection.
    void promise.then(clear, clear);
    return promise;
  }

  private async runTeardownIncarnation(
    lifecycle: ExtensionLifecycle,
    incarnation: ExtensionIncarnation,
    hooks?: ExtensionTeardownHooks,
    options: TeardownOptions = {}
  ): Promise<void> {
    const instance = lifecycle.instance;
    if (lifecycle.lease === incarnation) lifecycle.lease = undefined;
    const pendingFlush = incarnation.flushInFlight;
    if (pendingFlush) await pendingFlush.catch(() => undefined);
    // Re-read ownership after the await: a newer incarnation may have taken the instance/context
    // while this incarnation's flush was settling.
    const currentLease = this.getLiveContext(instance.api.id);
    const ownsCurrent = currentLease === incarnation.context;
    const superseded = instance.context !== incarnation.context;
    try {
      try {
        // Release THIS incarnation's ledger by identity even when a newer incarnation now owns the
        // instance: the ledger is per-incarnation, so this cannot touch the newer registration's
        // entries or host artifacts.
        this.host.unregisterArtifacts(instance.api.id, incarnation.registrations);
      } finally {
        // In a finally so a throwing host callback cannot leave slots rendering for a disabled
        // extension. A detached duplicate instance or a superseded incarnation no longer owns the
        // id: when a NEW context is live under the same id, clearing by id would wipe the current
        // owner's slots.
        if (ownsCurrent || currentLease === undefined) {
          this.host.clearUiOwner(instance.api.id);
        }
      }
    } finally {
      // Publish the disable before deactivate() so this turn's section snapshot stops advertising
      // tools that are already unregistered. Contained, but not silently: the hook publishes the
      // transition, so a throw is reported the same way from the join branch.
      if (!superseded) this.invokeRevokedHook(instance, incarnation, hooks);
      // Slow resource release last; everything it could still observe as registered is gone and the
      // lease is revoked. `finally` so a throwing host callback cannot skip the extension's own cleanup.
      try {
        if (
          this.canReinvokeDeactivate(lifecycle, incarnation) &&
          (!incarnation.deactivated || options.deactivateAgain === true)
        ) {
          if (options.deactivateAgain === true) incarnation.deactivated = false;
          incarnation.deactivationError = await this.deactivateExtension(instance);
          incarnation.deactivated = incarnation.deactivationError === undefined;
        }
      } finally {
        // Identity-checked after the await: a re-enable that completed while deactivate() was
        // running owns the instance now and must not be rolled back to inactive.
        if (!superseded && instance.context === incarnation.context) {
          const liveLease = this.getLiveContext(instance.api.id);
          if (liveLease === undefined || liveLease === incarnation.context) {
            instance.state = "inactive";
            instance.inactiveReason = undefined;
          }
        }
      }
    }
  }

  /**
   * Whether this incarnation's teardown may call the instance-wide `deactivate()`.
   *
   * A duplicate-id replacement keeps the old instance's own API object, so its late tail can still
   * call deactivate safely. But when the SAME instance was re-enabled while a revoked activation was
   * still in flight, the newer incarnation owns `instance.api`; calling the shared callback there
   * could tear down the newer incarnation's resources. Defer/skip that call while a newer
   * incarnation is live or activating (the old ledger is still released by identity above).
   */
  private canReinvokeDeactivate(lifecycle: ExtensionLifecycle, incarnation: ExtensionIncarnation): boolean {
    const superseded = lifecycle.instance.context !== incarnation.context;
    if (!superseded) return true;
    const lease = lifecycle.lease;
    if (lease !== undefined && lease !== incarnation) return false;
    const activating = lifecycle.activating;
    return activating === undefined || activating === incarnation;
  }

  private invokeRevokedHook(
    instance: ExtensionInstance,
    incarnation: ExtensionIncarnation,
    hooks?: ExtensionTeardownHooks
  ): void {
    const hook = hooks?.onRevoked;
    if (!hook) return;
    if (incarnation.revokedPublished) return;
    try {
      hook();
      incarnation.revokedPublished = true;
    } catch (error) {
      this.host.emitExtensionError(instance.api.id, "teardown", errorMessage(error));
    }
  }

  /** Wait for a concurrent external revoke's flush/teardown so a late activation tail can run. */
  async waitForExternalTeardown(incarnation: ExtensionIncarnation): Promise<void> {
    const pendingGate = incarnation.revokeGate;
    if (pendingGate) await pendingGate.promise.catch(() => undefined);
    const pendingFlush = incarnation.flushInFlight;
    if (pendingFlush) await pendingFlush.catch(() => undefined);
    const pendingTeardown = incarnation.teardownInFlight;
    if (pendingTeardown) await pendingTeardown.catch(() => undefined);
  }

  /**
   * Run an extension's registered flush phase, reporting a failure as `agent:extension-error` with
   * phase `flush` rather than letting it skip the remaining teardown phases.
   */
  async flushExtension(incarnation: ExtensionIncarnation): Promise<boolean> {
    if (incarnation.flushed) return true;
    const inFlight = incarnation.flushInFlight;
    if (inFlight) {
      const ok = await inFlight;
      if (ok) incarnation.flushed = true;
      return ok;
    }
    const promise = this.runFlushExtension(incarnation);
    incarnation.flushInFlight = promise;
    const clear = (): void => {
      if (incarnation.flushInFlight === promise) incarnation.flushInFlight = undefined;
    };
    void promise.then(clear, clear);
    const ok = await promise;
    if (ok) incarnation.flushed = true;
    return ok;
  }

  private async runFlushExtension(incarnation: ExtensionIncarnation): Promise<boolean> {
    const instance = incarnation.lifecycle.instance;
    const flush = incarnation.registrations.flush;
    if (!flush) return true;
    try {
      await withCallbackTimeout(
        Promise.resolve(flush(incarnation.context)),
        `extension "${instance.api.id}" flush`,
        this.callbackTimeoutMs
      );
      return true;
    } catch (err) {
      const error = toError(err);
      incarnation.flushError = error;
      this.host.emitExtensionError(instance.api.id, "flush", error.message);
      return false;
    }
  }

  /**
   * Release an extension's resources. Runs after artifact unregistration and lease revocation, and
   * is safe after a failed `activate()`. It may run twice for one incarnation (revoke during
   * activation); the extension contract requires teardown to be idempotent.
   */
  private async deactivateExtension(instance: ExtensionInstance): Promise<Error | undefined> {
    if (!instance.api.deactivate) return undefined;
    // `activate` was never called (load-declared-disabled / invalid id). Teardown mirrors the
    // lifecycle it is paired with, not invoke deactivate on an uninitialized extension.
    if (!instance.everActivated) return undefined;
    try {
      await withCallbackTimeout(
        Promise.resolve(instance.api.deactivate()),
        `extension "${instance.api.id}" deactivate`,
        this.callbackTimeoutMs
      );
      return undefined;
    } catch (err) {
      const error = toError(err);
      this.host.emitExtensionError(instance.api.id, "deactivate", error.message);
      return error;
    }
  }

  private notifyStateChanged(extensionId: string): void {
    this.host.runHostCallback(
      "onExtensionStateChanged",
      () => this.host.onExtensionStateChanged(extensionId),
      extensionId
    );
  }
}
