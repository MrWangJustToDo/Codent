/* eslint-disable max-lines -- Extension lifecycle state machine (load/replace/toggle/revoke/destroy).
   Lease/incarnation guards, replacement retraction and destroy-state fencing share one ordering
   contract. Extracted pieces: extension-teardown.ts (flush/revoke gate/teardown), registration-
   ledger.ts + registration-stacks.ts (per-incarnation artifacts), turn-context.ts (notices),
   loader.ts (normalization); this file keeps the ordering over them. */
/**
 * Extension lifecycle state machine.
 *
 * One {@link ExtensionLifecycle} exists per loaded extension instance (a duplicate-id replacement
 * retires the old record and creates a new one); one {@link ExtensionIncarnation} exists per
 * context/lease the instance ever received. All ownership, revocation and deferred-join checks use
 * the incarnation OBJECT identity rather than parallel id maps:
 *
 *   - `lifecycle.lease` is the currently published lease (registrations accepted only for it);
 *   - `lifecycle.activating` is the in-flight activation (cleared when it settles or is preempted);
 *   - `lifecycle.toggle` is the non-reentrant runtime enable/disable operation;
 *   - `lifecycle.revoke` / `lifecycle.replacing` dominate ordinary mutations and let a disable
 *     preempt a hung activation immediately;
 *   - teardown/flush/revocation progress lives on the incarnation itself.
 */

import { errorMessage, toError } from "../../utils/errors.js";
import { resolveExtensionOrder } from "../dispatch-order.js";

import { isBuiltinExtension } from "./builtin-origin.js";
import { withCallbackTimeout } from "./callback-timeout.js";
import { isExtensionId } from "./extension-id.js";
import { ExtensionTeardown } from "./extension-teardown.js";
import { createExtensionRegistrations, hasLiveRegistrations } from "./registration-ledger.js";
import { boundSectionContent, type DisabledNoticeCapture, type DisabledNoticeSnapshot } from "./turn-context.js";

import type { LogCategory, LogLevel } from "../agent-log/types.js";
import type { DispatchRank } from "../dispatch-order.js";
import type { ExtensionTeardownHost } from "./extension-teardown.js";
import type {
  ExtensionAPI,
  ExtensionActivation,
  ExtensionConfig,
  ExtensionContext,
  ExtensionInstance,
  ExtensionRegistrations,
  ExtensionTeardownHooks,
} from "./types.js";

type ActivationOutcome =
  { kind: "active" } | { kind: "revoked" } | { kind: "inactive"; reason: string } | { kind: "failed"; error: Error };

export interface ToggleResult {
  ok: boolean;
  message: string;
}

export interface ExtensionLifecycleHost extends ExtensionTeardownHost {
  createContext(
    api: ExtensionAPI,
    config: ExtensionConfig | undefined,
    registrations: ExtensionRegistrations
  ): ExtensionContext;
  emitExtensionError(extensionId: string, phase: string, error: string): void;
  writeExtensionLog(level: LogLevel, extensionId: string, message: string, category?: LogCategory): void;
  runHostCallback(label: string, run: () => void, extensionId?: string): void;
  onExtensionEnabled(extensionId: string): void;
  onToolRegistrationBatchComplete(): void;
  setEnabledNotice(extensionId: string, notice: string, sectionNames: readonly string[]): void;
  hasDisabledNotice(extensionId: string): boolean;
  snapshotDisabledNotices(extensionId: string): DisabledNoticeSnapshot;
  captureDisabledNotices(extensionId: string, snapshot: DisabledNoticeSnapshot): Promise<DisabledNoticeCapture>;
  applyDisabledNotices(
    extensionId: string,
    genericNotice: string,
    custom: string | undefined,
    sectionNotices: ReadonlyArray<readonly [string, string]>
  ): void;
  hasContextProvider(extensionId: string): boolean;
}

/** One activation lease: a context plus every in-flight teardown/flush fact scoped to it. */
export class ExtensionIncarnation {
  readonly abort = new AbortController();
  private revokedState = false;
  /** External revoke marker, set before flush/teardown so a late activation keeps the disable verdict. */
  get revoked(): boolean {
    return this.revokedState;
  }
  set revoked(value: boolean) {
    this.revokedState = value;
    // Revocation is a live boundary, not just a teardown marker: the lease is already refused while
    // the asynchronous flush runs, and in-flight `ctx.llm.complete` calls must cancel immediately
    // instead of spending tokens until `teardownIncarnation` aborts the signal later.
    if (value && !this.abort.signal.aborted) this.abort.abort("revoked");
  }
  /** Set by `destroyExtension`/`destroyAll`: the engine owns teardown, so no late activation tail. */
  destroyedByEngine = false;
  flushed = false;
  revokedPublished = false;
  deactivated = false;
  /** Last resource-cleanup failure; retained even after the dispatch surfaces were disabled. */
  deactivationError?: Error;
  /** Last flush failure (reported in the disable result, not only as an event). */
  flushError?: Error;
  flushInFlight?: Promise<boolean>;
  teardownInFlight?: Promise<void>;
  revokeGate?: { promise: Promise<void>; release: () => void };

  constructor(
    readonly lifecycle: ExtensionLifecycle,
    readonly context: ExtensionContext,
    readonly registrations: ExtensionRegistrations
  ) {}
}

/** Per-instance lifecycle record; all concurrency state hangs off this object. */
export class ExtensionLifecycle {
  /** Currently published lease (may be activating, active, or mid-revoke flush). */
  lease?: ExtensionIncarnation;
  /** In-flight activation (cleared when it settles or is preempted by a revoke). */
  activating?: ExtensionIncarnation;
  /** Latest incarnation created for this instance (the target of `destroyExtension`). */
  latest!: ExtensionIncarnation;
  /** Non-reentrant runtime toggle (enable/disable), with a settle promise for replacements. */
  toggle?: { done: Promise<void>; release: () => void };
  /** True while `destroyExtension` is tearing this lifecycle down (rejects runtime toggles). */
  destroying?: boolean;
  /** Monotonic counter bumped by every `destroyExtension` (cancels stale `applyEnabled` resumes). */
  destroyEpoch = 0;
  /** In-flight duplicate replacement; serializes concurrent loads of the same id. */
  replacing?: Promise<void>;
  /** In-flight revoke of an activating incarnation. */
  revoke?: { incarnation: ExtensionIncarnation; gate: Promise<void>; release: () => void };

  constructor(readonly instance: ExtensionInstance) {}

  get id(): string {
    return this.instance.api.id;
  }
}

export class ExtensionLifecycleEngine {
  private lifecycles: ExtensionLifecycle[] = [];
  private instanceLifecycles = new WeakMap<ExtensionInstance, ExtensionLifecycle>();
  private loadSequence = 0;
  private readonly ranks = new Map<string, DispatchRank>();
  private destroyed = false;
  private readonly teardown: ExtensionTeardown;

  constructor(
    private readonly host: ExtensionLifecycleHost,
    private readonly callbackTimeoutMs: number
  ) {
    this.teardown = new ExtensionTeardown(host, callbackTimeoutMs, (extensionId) => this.contextFor(extensionId));
  }

  // ==========================================================================
  // Read surface
  // ==========================================================================

  isDestroyed(): boolean {
    return this.destroyed;
  }

  instances(): ExtensionInstance[] {
    return this.lifecycles.map((lifecycle) => lifecycle.instance);
  }

  instanceOf(extensionId: string): ExtensionInstance | undefined {
    return this.findLifecycle(extensionId)?.instance;
  }

  contextFor(extensionIdOrOwner: string): ExtensionContext | undefined {
    const direct = this.findLifecycle(extensionIdOrOwner)?.lease;
    if (direct && !direct.revoked) return direct.context;
    // Callers that hold a registration owner id (tool execution, command dispatch) resolve the
    // exact live incarnation that owns it; a superseded/revoked incarnation's owner resolves to
    // nothing.
    for (const lifecycle of this.lifecycles) {
      const lease = lifecycle.lease;
      if (lease && !lease.revoked && lease.registrations.ownerId === extensionIdOrOwner) return lease.context;
    }
    return undefined;
  }

  leaseAbortSignal(extensionId: string): AbortSignal | undefined {
    const lease = this.findLifecycle(extensionId)?.lease;
    return lease && !lease.revoked ? lease.abort.signal : undefined;
  }

  isContextLive(context: ExtensionContext): boolean {
    const lease = this.findLifecycle(context.id)?.lease;
    return lease !== undefined && lease.context === context && !lease.revoked;
  }

  isActivating(extensionId: string): boolean {
    return this.findLifecycle(extensionId)?.activating !== undefined;
  }

  registrationsOf(extensionId: string): ExtensionRegistrations | undefined {
    return this.findLifecycle(extensionId)?.latest.registrations;
  }

  rankOf(extensionId: string): DispatchRank {
    return this.ranks.get(extensionId) ?? { order: resolveExtensionOrder(undefined), seq: Number.MAX_SAFE_INTEGER };
  }

  private findLifecycle(extensionId: string): ExtensionLifecycle | undefined {
    return this.lifecycles.find((lifecycle) => lifecycle.id === extensionId);
  }

  // ==========================================================================
  // Load / duplicate replacement
  // ==========================================================================

  async loadExtension(api: ExtensionAPI, config?: ExtensionConfig): Promise<ExtensionInstance> {
    if (this.destroyed) throw new Error("ExtensionRunner has been destroyed");
    while (true) {
      const existing = this.findLifecycle(api.id);
      if (!existing) break;
      if (existing.replacing) {
        await existing.replacing.catch(() => undefined);
        if (this.destroyed) throw new Error("ExtensionRunner has been destroyed");
        continue;
      }
      const task = this.replaceDuplicate(existing, api, config);
      const settled = task.then(
        () => undefined,
        () => undefined
      );
      existing.replacing = settled;
      try {
        return await task;
      } finally {
        if (existing.replacing === settled) existing.replacing = undefined;
      }
    }
    if (this.destroyed) throw new Error("ExtensionRunner has been destroyed");
    return this.installExtension(api, config);
  }

  private async replaceDuplicate(
    existing: ExtensionLifecycle,
    api: ExtensionAPI,
    config?: ExtensionConfig
  ): Promise<ExtensionInstance> {
    const duplicate = existing.instance;
    const duplicateWasActive = duplicate.state === "active";
    // An inactive/disabled duplicate with a disabled notice on the wire needs its replacement to
    // retract (or refresh) that notice when it activates/fails. Named-section notices are cleared
    // from the runner without a retraction: a stale section kind must vanish (the reloaded
    // definition no longer owns it); any copy already on the wire is superseded only when the new
    // provider emits that kind again or compaction drops it.
    const previousHadDisabledNotice = this.host.hasDisabledNotice(api.id);
    // Snapshot the old provider's disabled-content producers BEFORE teardown unsubscribes them,
    // so replacing with a disabled (or failed) instance keeps the same custom/section notices a
    // normal runtime disable would announce.
    const noticeSnapshot = duplicateWasActive ? this.host.snapshotDisabledNotices(api.id) : undefined;
    this.host.writeExtensionLog(
      "warn",
      api.id,
      `duplicate extension id — replacing the earlier instance (${duplicate.api.name ?? "unnamed"})`
    );
    try {
      await this.quiesceForReplacement(existing);
    } catch (error) {
      this.host.emitExtensionError(api.id, "teardown", `replacing duplicate instance: ${errorMessage(error)}`);
      // Fail closed: the old lifecycle/ledger stays in place so a later retry (or a disable) can
      // finish releasing its residual artifacts. Installing a replacement over them used to leave
      // an unreleasable ledger and let the old tail unregister the replacement's same-named tool.
      if (this.destroyed) throw new Error("ExtensionRunner has been destroyed");
      throw toError(error);
    }
    if (this.destroyed) throw new Error("ExtensionRunner has been destroyed");
    this.lifecycles = this.lifecycles.filter((lifecycle) => lifecycle !== existing);
    this.updateRankForReplacement(api);
    this.host.clearNotices(api.id);
    const duplicateWasActiveAndDisabled = duplicateWasActive && config?.enabled === false;
    const replacementNotice = duplicateWasActiveAndDisabled
      ? `Extension "${api.name ?? api.id}" is disabled — its tools and commands are unavailable.`
      : "";
    this.host.runHostCallback(
      "onExtensionDisabled",
      () => this.host.onExtensionDisabled(api.id, replacementNotice),
      api.id
    );
    // A host callback may destroy the runner synchronously; never install a new incarnation into a
    // destroyed lifecycle engine (its registrations would have no teardown path left).
    if (this.destroyed) throw new Error("ExtensionRunner has been destroyed");
    return this.installExtension(api, config, {
      wasActive: duplicateWasActive,
      announcedNotice: replacementNotice,
      ...(noticeSnapshot ? { noticeSnapshot } : {}),
      ...(previousHadDisabledNotice ? { previousHadDisabledNotice: true } : {}),
    });
  }

  /**
   * Bring an old lifecycle to a safe point before replacement: wait out a running revoke or toggle,
   * preempting an activation that is currently inside `activate()` (the same revoke path a disable
   * uses, so a hung activation cannot block replacement), then tear down its latest incarnation.
   */
  private async quiesceForReplacement(lifecycle: ExtensionLifecycle): Promise<void> {
    let preempted = false;
    while (true) {
      if (lifecycle.revoke) {
        await lifecycle.revoke.gate.catch(() => undefined);
        continue;
      }
      if (lifecycle.toggle) {
        const activation = lifecycle.activating;
        if (activation && (activation.revoked || lifecycle.lease !== activation)) {
          // An external revoke/destroy already fenced this activation without settling its toggle
          // (for example `destroyExtension` during a hung runtime enable). Waiting on that toggle
          // would block replacement forever; drop the abandoned marker and release the guard.
          activation.revoked = true;
          if (lifecycle.activating === activation) lifecycle.activating = undefined;
          this.releaseToggle(lifecycle);
          continue;
        }
        if (activation && lifecycle.lease === activation && !activation.revoked) {
          await this.revokeForReplacement(lifecycle, activation);
          preempted = true;
          continue;
        }
        await lifecycle.toggle.done.catch(() => undefined);
        continue;
      }
      break;
    }
    if (preempted && lifecycle.lease === undefined) return;
    const target = lifecycle.latest;
    if (!target) return;
    await this.teardown.runExternalRevoke(lifecycle, target);
  }

  private async revokeForReplacement(lifecycle: ExtensionLifecycle, incarnation: ExtensionIncarnation): Promise<void> {
    const gate = this.teardown.openRevokeGate(incarnation);
    incarnation.revoked = true;
    try {
      await this.teardown.flushExtension(incarnation);
      await this.teardown.teardownIncarnation(lifecycle, incarnation);
    } finally {
      gate.release();
      if (lifecycle.activating === incarnation) lifecycle.activating = undefined;
      this.releaseToggle(lifecycle);
    }
  }

  private async installExtension(
    api: ExtensionAPI,
    config?: ExtensionConfig,
    replacement?: {
      wasActive: boolean;
      noticeSnapshot?: DisabledNoticeSnapshot;
      announcedNotice?: string;
      previousHadDisabledNotice?: boolean;
    }
  ): Promise<ExtensionInstance> {
    if (this.destroyed) throw new Error("ExtensionRunner has been destroyed");
    const registrations = createExtensionRegistrations(api.id);
    this.ensureRank(api);
    const context = this.host.createContext(api, config, registrations);
    const invalid = !isExtensionId(api.id);
    const instance: ExtensionInstance = invalid
      ? { api, context, state: "error", error: invalidIdError(api.id) }
      : { api, context, state: "inactive", ...(config ? { config } : {}) };
    const lifecycle = new ExtensionLifecycle(instance);
    const incarnation = new ExtensionIncarnation(lifecycle, context, registrations);
    lifecycle.latest = incarnation;
    this.instanceLifecycles.set(instance, lifecycle);
    this.lifecycles.push(lifecycle);

    if (invalid) {
      const error = instance.error!;
      this.host.writeExtensionLog("error", api.id || "unknown", error.message);
      this.host.emitExtensionError(api.id || "unknown", "config", error.message);
      this.notifyStateChanged(api.id);
      return instance;
    }
    if (config?.enabled === false) {
      const genericNotice = `Extension "${api.name ?? api.id}" is disabled — its tools and commands are unavailable.`;
      if (replacement?.wasActive) {
        if (replacement.noticeSnapshot) {
          const applied = await this.applyReplacementDisabledNotices(
            lifecycle,
            incarnation,
            replacement.noticeSnapshot,
            genericNotice,
            replacement.announcedNotice
          );
          if (this.destroyed) throw new Error("ExtensionRunner has been destroyed");
          if (!applied) return instance;
        } else {
          this.host.setDisabledNotice(api.id, genericNotice);
        }
      } else if (replacement?.previousHadDisabledNotice) {
        this.host.setDisabledNotice(api.id, genericNotice);
      }
      this.notifyStateChanged(api.id);
      return instance;
    }
    const outcome = await this.activateInstance(lifecycle, incarnation, {
      // A replacement of an ACTIVE instance that fails/inactivates must announce its disabled state
      // (the old tools/sections were already torn down by `quiesceForReplacement`).
      announceDisabled: replacement?.wasActive === true,
    });
    // destroyAll() may have run during the awaited activation: never report a dead instance as a
    // successful install.
    if (this.destroyed) throw new Error("ExtensionRunner has been destroyed");
    if (outcome.kind === "inactive" && replacement?.wasActive) {
      const genericNotice = `Extension "${api.name ?? api.id}" is loaded but inactive: ${outcome.reason} — its tools and commands are unavailable.`;
      if (replacement.noticeSnapshot) {
        const applied = await this.applyReplacementDisabledNotices(
          lifecycle,
          incarnation,
          replacement.noticeSnapshot,
          genericNotice,
          replacement.announcedNotice
        );
        if (this.destroyed) throw new Error("ExtensionRunner has been destroyed");
        if (!applied) return instance;
      } else {
        this.host.setDisabledNotice(api.id, genericNotice);
      }
    } else if (outcome.kind === "failed" && replacement?.wasActive && replacement.noticeSnapshot) {
      const genericNotice = `Extension "${api.name ?? api.id}" failed to activate (${outcome.error.message}); its tools and commands are unavailable.`;
      const applied = await this.applyReplacementDisabledNotices(
        lifecycle,
        incarnation,
        replacement.noticeSnapshot,
        genericNotice,
        replacement.announcedNotice
      );
      if (this.destroyed) throw new Error("ExtensionRunner has been destroyed");
      if (!applied) return instance;
    } else if (outcome.kind === "active" && replacement?.previousHadDisabledNotice) {
      // The old inactive/disabled duplicate's notice was cleared above; retract it explicitly so a
      // model wire that still carries the old `<ctx kind="ext:...">` notice learns the extension is
      // back (the normal re-enable path writes this same retraction).
      this.host.setEnabledNotice(api.id, extensionEnabledNotice(api, true), []);
    } else if (outcome.kind === "inactive" && replacement?.previousHadDisabledNotice && !replacement.wasActive) {
      this.host.setDisabledNotice(
        api.id,
        `Extension "${api.name ?? api.id}" is loaded but inactive: ${outcome.reason} — its tools and commands are unavailable.`
      );
    } else if (outcome.kind === "failed" && replacement?.previousHadDisabledNotice && !replacement.wasActive) {
      this.host.setDisabledNotice(
        api.id,
        `Extension "${api.name ?? api.id}" failed to activate (${outcome.error.message}); its tools and commands are unavailable.`
      );
    }
    if (outcome.kind !== "revoked") this.notifyStateChanged(api.id);
    return instance;
  }

  /** True while `incarnation` is still the latest live owner of `lifecycle` and was not revoked. */
  private replacementOwns(lifecycle: ExtensionLifecycle, incarnation: ExtensionIncarnation): boolean {
    return (
      this.lifecycles.includes(lifecycle) &&
      lifecycle.latest === incarnation &&
      lifecycle.instance.context === incarnation.context &&
      !incarnation.revoked
    );
  }

  /** Update the CURRENT turn snapshot with custom wording when it differs from the generic notice. */
  private publishFinalDisabledNotice(extensionId: string, genericNotice: string, custom: string | undefined): void {
    const finalNotice = custom === undefined ? genericNotice : boundSectionContent(custom);
    if (finalNotice === genericNotice) return;
    this.host.runHostCallback(
      "onExtensionDisabled",
      () => this.host.onExtensionDisabled(extensionId, finalNotice),
      extensionId
    );
  }

  /**
   * Apply the old provider's snapshotted custom/section disabled notices to a replacement whose
   * activation ended disabled/inactive/failed. Returns false when a concurrent replacement/disable
   * took ownership while the notice producers were awaited (nothing may be written then).
   */
  private async applyReplacementDisabledNotices(
    lifecycle: ExtensionLifecycle,
    incarnation: ExtensionIncarnation,
    snapshot: DisabledNoticeSnapshot,
    genericNotice: string,
    announcedNotice?: string
  ): Promise<boolean> {
    if (!this.replacementOwns(lifecycle, incarnation)) return false;
    const { custom, sectionNotices } = await this.host.captureDisabledNotices(lifecycle.id, snapshot);
    if (this.destroyed) throw new Error("ExtensionRunner has been destroyed");
    if (!this.replacementOwns(lifecycle, incarnation)) return false;
    const instance = lifecycle.instance;
    const disabledSections = snapshot.disabledSections;
    if (disabledSections) instance.disabledSections = [...disabledSections.keys()];
    this.host.setDisabledNotice(lifecycle.id, genericNotice);
    this.host.applyDisabledNotices(lifecycle.id, genericNotice, custom, sectionNotices);
    const finalNotice = custom === undefined ? genericNotice : boundSectionContent(custom);
    if (finalNotice !== announcedNotice) {
      this.host.runHostCallback(
        "onExtensionDisabled",
        () => this.host.onExtensionDisabled(lifecycle.id, finalNotice),
        lifecycle.id
      );
    }
    return true;
  }

  // ==========================================================================
  // Runtime toggle
  // ==========================================================================

  async setEnabled(extensionId: string, enabled: boolean): Promise<ToggleResult> {
    if (this.destroyed) return { ok: false, message: "ExtensionRunner has been destroyed" };
    const lifecycle = this.findLifecycle(extensionId);
    if (lifecycle?.destroying) {
      return { ok: false, message: `Extension "${extensionId}" is being destroyed` };
    }
    if (lifecycle?.revoke || lifecycle?.replacing) {
      return { ok: false, message: `Extension "${extensionId}" is already being toggled` };
    }
    // Disabling an activating instance is the one preemptive path: a hung activation must stay
    // disable-able. Checked BEFORE the toggle guard (a runtime enable holds both).
    if (lifecycle?.activating) {
      if (!enabled) return this.revokeActivating(lifecycle);
      return { ok: false, message: `Extension "${extensionId}" is still activating — try again when it finishes` };
    }
    if (!lifecycle) return { ok: false, message: `Extension "${extensionId}" not loaded` };
    if (lifecycle.toggle) {
      return { ok: false, message: `Extension "${extensionId}" is already being toggled` };
    }
    const toggle = this.createToggleGuard();
    lifecycle.toggle = toggle;
    try {
      return await this.applyEnabled(lifecycle, enabled);
    } finally {
      if (lifecycle.toggle === toggle) lifecycle.toggle = undefined;
      toggle.release();
    }
  }

  /** One non-reentrant toggle guard shape, shared by runtime toggles and single-extension destroy. */
  private createToggleGuard(): { done: Promise<void>; release: () => void } {
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { done, release };
  }

  private releaseToggle(lifecycle: ExtensionLifecycle): void {
    const toggle = lifecycle.toggle;
    if (!toggle) return;
    lifecycle.toggle = undefined;
    toggle.release();
  }

  private async revokeActivating(lifecycle: ExtensionLifecycle): Promise<ToggleResult> {
    const instance = lifecycle.instance;
    const incarnation = lifecycle.activating;
    if (!incarnation) {
      return { ok: false, message: `Extension "${lifecycle.id}" is still activating — try again when it finishes` };
    }
    const gate = this.teardown.openRevokeGate(incarnation);
    const entry = { incarnation, gate: gate.promise, release: gate.release };
    lifecycle.revoke = entry;
    try {
      // Snapshot before teardown unsubscribes the provider, so the hung-activation revoke announces
      // the same custom/named notice as a normal disable.
      const noticeSnapshot = this.host.snapshotDisabledNotices(lifecycle.id);
      // Fence the in-flight activation BEFORE anything awaits.
      incarnation.revoked = true;
      // Flush while the lease is STILL LIVE (flush is documented to receive a usable context).
      await this.teardown.flushExtension(incarnation);
      const revokedNotice = `Extension "${instance.api.name ?? lifecycle.id}" is disabled — its tools and commands are unavailable.`;
      const disabledSections = noticeSnapshot.disabledSections;
      let teardownError: unknown;
      try {
        await this.teardown.teardownIncarnation(lifecycle, incarnation, {
          onRevoked: () =>
            this.teardown.announceDisabled(
              instance,
              incarnation,
              revokedNotice,
              disabledSections ? [...disabledSections.keys()] : undefined
            ),
        });
      } catch (error) {
        teardownError = error;
        this.host.emitExtensionError(instance.api.id, "teardown", errorMessage(error));
      }
      if (!this.destroyed) {
        const { custom, sectionNotices } = await this.host.captureDisabledNotices(lifecycle.id, noticeSnapshot);
        if (!this.destroyed && instance.context === incarnation.context && this.lifecycles.includes(lifecycle)) {
          this.host.applyDisabledNotices(lifecycle.id, revokedNotice, custom, sectionNotices);
          this.publishFinalDisabledNotice(lifecycle.id, revokedNotice, custom);
        }
      }
      return this.disabledResult(
        incarnation,
        `Extension "${lifecycle.id}" disabled; its activation was revoked`,
        teardownError
      );
    } finally {
      if (lifecycle.activating === incarnation) lifecycle.activating = undefined;
      this.releaseToggle(lifecycle);
      if (lifecycle.revoke === entry) lifecycle.revoke = undefined;
      gate.release();
    }
  }

  private async applyEnabled(lifecycle: ExtensionLifecycle, enabled: boolean): Promise<ToggleResult> {
    const instance = lifecycle.instance;
    const id = lifecycle.id;
    const destroyEpoch = lifecycle.destroyEpoch;

    const already =
      instance.state === "active" &&
      lifecycle.lease !== undefined &&
      !lifecycle.lease.revoked &&
      lifecycle.revoke === undefined;
    if (enabled && already) return { ok: true, message: `Extension "${id}" already enabled` };
    if (!enabled && instance.state === "inactive" && !this.hasLiveArtifacts(lifecycle)) {
      return this.disabledResult(lifecycle.latest, `Extension "${id}" already disabled`);
    }
    if (enabled && !isExtensionId(id)) {
      return { ok: false, message: `Extension "${id}" has an invalid id and cannot be enabled` };
    }

    // Release residual artifacts before installing a fresh incarnation; a cleanup that still fails
    // aborts the enable instead of stacking a second copy of every hook over the old one.
    if (enabled && instance.state !== "active" && this.hasLiveArtifacts(lifecycle)) {
      try {
        await this.teardown.teardownIncarnation(lifecycle, lifecycle.latest);
      } catch (error) {
        this.host.emitExtensionError(id, "teardown", errorMessage(error));
        return { ok: false, message: `Failed to clean up "${id}" before enabling: ${errorMessage(error)}` };
      }
      if (this.destroyed) return { ok: false, message: "ExtensionRunner has been destroyed" };
      if (lifecycle.destroyEpoch !== destroyEpoch) {
        return { ok: false, message: `Extension "${id}" was destroyed while enabling` };
      }
    }

    if (enabled) {
      if (this.destroyed) return { ok: false, message: "ExtensionRunner has been destroyed" };
      if (lifecycle.destroyEpoch !== destroyEpoch) {
        return { ok: false, message: `Extension "${id}" was destroyed while enabling` };
      }
      const registrations = createExtensionRegistrations(instance.api.id);
      const context = this.host.createContext(instance.api, instance.config, registrations);
      const incarnation = new ExtensionIncarnation(lifecycle, context, registrations);
      lifecycle.latest = incarnation;
      const wasActivated = instance.everActivated === true;
      const outcome = await this.activateInstance(lifecycle, incarnation, { announceDisabled: true });
      // A destroy while the activation was awaited must not touch host callbacks/notices or report
      // success. A concurrent disable/replace during activation also revokes this incarnation; the
      // old activation must not overwrite the newer disable notice or state.
      if (this.destroyed) return { ok: false, message: "ExtensionRunner has been destroyed" };
      const stillOwnsActivation =
        !incarnation.revoked && lifecycle.latest === incarnation && instance.context === context;
      if (!stillOwnsActivation) {
        return { ok: false, message: `Extension "${id}" was disabled while activating` };
      }
      if (outcome.kind === "active") {
        this.host.setEnabledNotice(
          id,
          extensionEnabledNotice(instance.api, wasActivated),
          instance.disabledSections ?? []
        );
        instance.disabledSections = undefined;
        this.host.runHostCallback("onExtensionEnabled", () => this.host.onExtensionEnabled(id), id);
        this.notifyStateChanged(id);
        return { ok: true, message: `Extension "${id}" enabled` };
      }
      // Defensive: `stillOwnsActivation` above normally rejects a revoked outcome already; keep the
      // explicit result for hosts whose activation path can return revoked with the lease still owned.
      if (outcome.kind === "revoked") {
        return { ok: false, message: `Extension "${id}" was disabled while activating` };
      }
      if (outcome.kind === "inactive") {
        this.host.setDisabledNotice(
          id,
          `Extension "${instance.api.name ?? id}" is loaded but inactive: ${outcome.reason} — its tools and commands are unavailable.`
        );
        this.notifyStateChanged(id);
        return { ok: false, message: `Extension "${id}" is loaded but inactive: ${outcome.reason}` };
      }
      this.notifyStateChanged(id);
      return { ok: false, message: `Failed to enable "${id}": ${outcome.error.message}` };
    }

    // Disable path: snapshot providers before destroy unsubscribes them.
    const noticeSnapshot = this.host.snapshotDisabledNotices(id);
    const disabledSections = noticeSnapshot.disabledSections;
    const genericNotice = `Extension "${instance.api.name ?? id}" is disabled — its tools and commands are unavailable.`;
    const incarnation = lifecycle.latest;
    let published = false;
    const publishDisabledTransition = (): void => {
      this.teardown.announceDisabled(
        instance,
        incarnation,
        genericNotice,
        disabledSections ? [...disabledSections.keys()] : undefined
      );
      published = true;
    };
    let teardownError: unknown;
    try {
      await this.teardown.runExternalRevoke(lifecycle, incarnation, { onRevoked: publishDisabledTransition });
    } catch (error) {
      teardownError = error;
      if (instance.context === incarnation.context) instance.state = "inactive";
      this.host.emitExtensionError(id, "teardown", errorMessage(error));
    }
    if (this.destroyed || lifecycle.destroyEpoch !== destroyEpoch) {
      return this.disabledResult(incarnation, `Extension "${id}" disabled`, teardownError);
    }
    // Fallback covers a teardown that threw before the hook, or a hook that threw itself.
    if (!published) {
      try {
        publishDisabledTransition();
      } catch (error) {
        this.host.emitExtensionError(id, "teardown", errorMessage(error));
      }
    }
    const { custom, sectionNotices } = await this.host.captureDisabledNotices(id, noticeSnapshot);
    if (this.destroyed || lifecycle.destroyEpoch !== destroyEpoch) {
      return this.disabledResult(incarnation, `Extension "${id}" disabled`, teardownError);
    }
    if (instance.context !== incarnation.context || !this.lifecycles.includes(lifecycle)) {
      return this.disabledResult(incarnation, `Extension "${id}" disabled`, teardownError);
    }
    this.host.applyDisabledNotices(id, genericNotice, custom, sectionNotices);
    this.publishFinalDisabledNotice(id, genericNotice, custom);
    return this.disabledResult(incarnation, `Extension "${id}" disabled`, teardownError);
  }

  /** Disabling dispatch succeeds even if resource cleanup fails; the operation must report both. */
  private disabledResult(incarnation: ExtensionIncarnation, message: string, teardownError?: unknown): ToggleResult {
    const error = teardownError ?? incarnation.deactivationError ?? incarnation.flushError;
    return error === undefined
      ? { ok: true, message }
      : { ok: false, message: `${message} with errors: ${errorMessage(error)}` };
  }

  // ==========================================================================
  // Activation
  // ==========================================================================

  private async activateInstance(
    lifecycle: ExtensionLifecycle,
    incarnation: ExtensionIncarnation,
    options: { announceDisabled?: boolean } = {}
  ): Promise<ActivationOutcome> {
    const instance = lifecycle.instance;
    const context = incarnation.context;
    const announceOnFailure = options.announceDisabled === true;
    // All synchronous up to the first await: publish the lease and the activation marker together.
    instance.context = context;
    lifecycle.lease = incarnation;
    lifecycle.activating = incarnation;
    this.host.clearNotices(lifecycle.id);
    try {
      instance.everActivated = true;
      const activation = await withCallbackTimeout(
        Promise.resolve(instance.api.activate(context)),
        `extension "${lifecycle.id}" activate`,
        this.callbackTimeoutMs
      );
      // A teardown during activation revokes the lease; the activation must not resurrect it.
      const revokedElsewhere = incarnation.revoked;
      if (lifecycle.lease !== incarnation || revokedElsewhere) {
        await this.teardown.waitForExternalTeardown(incarnation);
        // Always run the incarnation-scoped tail pass, even when a newer incarnation now owns
        // `instance.context`: it releases this incarnation's own tracked artifacts by identity
        // (resources it acquired AFTER the external teardown ran), and teardown decides whether
        // re-invoking the shared `deactivate()` is safe. Host error reporting is suppressed when
        // the engine was destroyed, so a late failure cannot hit closed sinks/session state.
        try {
          await this.teardown.teardownIncarnation(lifecycle, incarnation, undefined, { deactivateAgain: true });
        } catch (teardownError) {
          if (!incarnation.destroyedByEngine && !this.destroyed) {
            this.host.emitExtensionError(lifecycle.id, "activate-teardown", toError(teardownError).message);
          }
        }
        return { kind: "revoked" };
      }
      const activationResult = activation as ExtensionActivation | undefined | null;
      if (typeof activationResult?.inactive === "string" && activationResult.inactive.trim()) {
        try {
          await this.teardown.teardownIncarnation(lifecycle, incarnation);
        } catch (teardownError) {
          this.host.emitExtensionError(lifecycle.id, "activate-teardown", toError(teardownError).message);
        }
        // A concurrent disable/replace revoked this activation while the inactive-branch teardown
        // was awaited: that operation owns the verdict/notice now.
        if (incarnation.revoked || lifecycle.latest !== incarnation) {
          return { kind: "revoked" };
        }
        if (instance.context === context) {
          instance.state = "inactive";
          instance.error = undefined;
          instance.inactiveReason = activationResult.inactive;
        }
        return { kind: "inactive", reason: activationResult.inactive };
      }
      instance.state = "active";
      instance.error = undefined;
      instance.inactiveReason = undefined;
      this.host.runHostCallback(
        "onToolRegistrationBatchComplete",
        () => this.host.onToolRegistrationBatchComplete(),
        lifecycle.id
      );
      return { kind: "active" };
    } catch (err) {
      const error = toError(err);
      const revokedElsewhere = incarnation.revoked;
      const ownsInstance = instance.context === context;
      try {
        // Flush before teardown, like every other exit path; an external revoke already runs its
        // own flush/teardown, so join it instead of flushing concurrently. The tail pass always
        // runs for this incarnation — it releases this incarnation's own tracked artifacts even
        // when a newer incarnation now owns the instance — while teardown guards the shared
        // `deactivate()` callback against touching a newer live/activating incarnation.
        if (!revokedElsewhere) await this.teardown.flushExtension(incarnation);
        await this.teardown.waitForExternalTeardown(incarnation);
        await this.teardown.teardownIncarnation(lifecycle, incarnation, undefined, { deactivateAgain: true });
      } catch (teardownError) {
        if (!incarnation.destroyedByEngine && !this.destroyed) {
          this.host.emitExtensionError(lifecycle.id, "activate-teardown", toError(teardownError).message);
        }
      }
      if (incarnation.destroyedByEngine || this.destroyed) return { kind: "revoked" };
      // An external revoke keeps the disable verdict; a superseded incarnation must not mark the
      // newer owner as errored; otherwise record the activation failure.
      if (ownsInstance && !incarnation.revoked) {
        instance.state = "error";
        instance.error = error;
        instance.inactiveReason = undefined;
        if (announceOnFailure) {
          this.host.setDisabledNotice(
            lifecycle.id,
            `Extension "${instance.api.name ?? lifecycle.id}" failed to activate (${error.message}); its tools and commands are unavailable.`
          );
        }
      }
      this.host.emitExtensionError(lifecycle.id, "activate", error.message);
      return { kind: "failed", error };
    } finally {
      if (lifecycle.activating === incarnation) lifecycle.activating = undefined;
    }
  }

  // ==========================================================================
  // Destroy
  // ==========================================================================

  async destroyExtension(instance: ExtensionInstance, hooks?: ExtensionTeardownHooks): Promise<void> {
    const lifecycle = this.instanceLifecycles.get(instance);
    if (!lifecycle) return;
    const incarnation = lifecycle.latest;
    if (!incarnation) return;
    const wasActivating = lifecycle.activating === incarnation;
    // Serialize against runtime toggles like every other revoke path. Without this guard a
    // `setEnabled(true)` arriving while teardown awaits flush/deactivate saw `state === "active"`
    // and returned "already enabled" for an instance that was being destroyed. `destroying` also
    // rejects the early `activating` disable path while this revoke is in flight.
    lifecycle.destroying = true;
    lifecycle.destroyEpoch += 1;
    const guard = lifecycle.toggle ? undefined : this.createToggleGuard();
    if (guard) lifecycle.toggle = guard;
    // Fence the incarnation synchronously so the `already` check cannot pass once destroy began.
    incarnation.revoked = true;
    incarnation.destroyedByEngine = true;
    try {
      await this.teardown.runExternalRevoke(lifecycle, incarnation, hooks);
    } finally {
      if (wasActivating) this.abandonActivation(lifecycle, incarnation);
      if (guard && lifecycle.toggle === guard) this.releaseToggle(lifecycle);
      lifecycle.destroying = false;
    }
  }

  async destroyAll(cleanup: () => void): Promise<void> {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const lifecycle of [...this.lifecycles]) {
      const incarnation = lifecycle.latest;
      const wasActivating = incarnation !== undefined && lifecycle.activating === incarnation;
      if (incarnation) {
        incarnation.revoked = true;
        incarnation.destroyedByEngine = true;
      }
      try {
        if (incarnation) await this.teardown.runExternalRevoke(lifecycle, incarnation);
      } catch (err) {
        this.host.emitExtensionError(lifecycle.id, "destroy", errorMessage(err));
      } finally {
        if (incarnation && wasActivating) this.abandonActivation(lifecycle, incarnation);
      }
    }
    this.lifecycles = [];
    this.ranks.clear();
    this.instanceLifecycles = new WeakMap();
    cleanup();
    this.host.runHostCallback("onExtensionStateChanged", () => this.host.onExtensionStateChanged(""), "destroyAll");
  }

  // ==========================================================================
  // Helpers
  // ==========================================================================

  private hasLiveArtifacts(lifecycle: ExtensionLifecycle): boolean {
    return (
      lifecycle.lease !== undefined ||
      this.host.hasContextProvider(lifecycle.id) ||
      hasLiveRegistrations(lifecycle.latest.registrations)
    );
  }

  /** Release a pending activation's toggle when an external revoke/destroy abandoned it. */
  private abandonActivation(lifecycle: ExtensionLifecycle, incarnation: ExtensionIncarnation): void {
    if (lifecycle.activating !== incarnation) return;
    lifecycle.activating = undefined;
    this.releaseToggle(lifecycle);
  }

  private ensureRank(api: ExtensionAPI): void {
    if (this.ranks.has(api.id)) return;
    this.ranks.set(api.id, {
      order: resolveExtensionOrder(api.order),
      seq: this.loadSequence++,
      ...(isBuiltinExtension(api) ? { builtin: true } : {}),
    });
  }

  private updateRankForReplacement(api: ExtensionAPI): void {
    const previous = this.ranks.get(api.id);
    if (!previous) return;
    const next: DispatchRank = { ...previous, order: resolveExtensionOrder(api.order) };
    if (isBuiltinExtension(api)) next.builtin = true;
    else delete next.builtin;
    this.ranks.set(api.id, next);
  }

  private notifyStateChanged(extensionId: string): void {
    this.host.runHostCallback(
      "onExtensionStateChanged",
      () => this.host.onExtensionStateChanged(extensionId),
      extensionId
    );
  }
}

function extensionEnabledNotice(api: Pick<ExtensionAPI, "id" | "name">, again: boolean): string {
  return `Extension "${api.name ?? api.id}" is ${again ? "enabled again" : "enabled"} — its tools and commands are available.`;
}

function invalidIdError(id: string): Error {
  return new Error(
    `Invalid extension id "${id}": ids must match [A-Za-z][A-Za-z0-9._/-]* (it becomes a <ctx kind> tag).`
  );
}
