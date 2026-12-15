/**
 * The single registration ledger for one extension instance.
 *
 * Every registration surface records itself in the same per-incarnation ledger shape
 * (`ExtensionRegistrations`, created by {@link createExtensionRegistrations}) and is released
 * through the same rule:
 *
 *  - **tracked by identity** ({@link trackRegistration}): a repeated item is one artifact, not
 *    two ledger entries — otherwise disposing it once left a stale entry keeping `hasLiveArtifacts`
 *    true forever;
 *  - **self-retiring** ({@link releaseTrackedRegistration}): a disposer the extension calls itself
 *    releases the underlying artifact FIRST, then detaches the ledger entry, so a throwing release
 *    (or a release that declines because a newer registration replaced it) stays in the ledger;
 *  - **one release walk** ({@link releaseExtensionRegistrations}): every surface is attempted
 *    best-effort, failed items stay in place for retry, and the first failure is rethrown;
 *  - **one liveness reading** ({@link hasLiveRegistrations}): checks the ledger itself, not a
 *    parallel flag, so a residual artifact always keeps the cleanup path reachable.
 */

import { toError } from "../../utils/errors.js";

import type { ExtensionRegistrations } from "./types.js";

/** Per-surface host operations needed while releasing the ledger (kept pure by the caller). */
export interface RegistrationReleaseHandlers {
  removeTool(name: string): void;
  removeCommand(name: string): void;
  /** Drop the transformer owned by one incarnation owner id (not a bare extension id). */
  clearMessageTransformer(ownerId: string): void;
  /** Runs after the tool batch, even when a tool release failed. */
  afterTools?: (hadTools: boolean) => void;
}

let registrationOwnerSeq = 0;

/** Build an empty ledger with every registration surface present, under a fresh owner identity. */
export function createExtensionRegistrations(extensionId: string): ExtensionRegistrations {
  return {
    ownerId: `${extensionId}#${++registrationOwnerSeq}`,
    tools: [],
    commands: [],
    unsubInterceptors: [],
    unsubObservers: [],
    unsubTurnContext: [],
    toolOutputDecoratorDisposers: [],
    messageTransformers: [],
    flush: null,
    exitFlush: null,
    exitFlushRef: null,
  };
}

/** Drop every occurrence of one item from its ledger list. */
export function detachRegistration<T>(list: T[] | undefined, item: T): void {
  if (!list) return;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index] === item) list.splice(index, 1);
  }
}

/** Record one item in a ledger, ignoring a repeat of the same value. */
export function trackRegistration<T>(list: T[] | undefined, item: T): void {
  if (list && !list.includes(item)) list.push(item);
}

/**
 * Release one self-retiring registration: run the release, then remove its ledger entry.
 *
 * Release FIRST: marking the entry gone before the release ran made a throwing host disposer
 * impossible to retry (the next call saw no ledger entry and returned). A release that returns
 * `false` declined on purpose — e.g. a stale message-transformer disposer whose registration was
 * already replaced — and leaves the entry because it still belongs to the live registration.
 */
export function releaseTrackedRegistration<T>(list: T[] | undefined, item: T, release: () => boolean | void): boolean {
  const released = release();
  if (released === false) return false;
  detachRegistration(list, item);
  return true;
}

/** Whether the ledger still names any registration artifact. */
export function hasLiveRegistrations(registrations: ExtensionRegistrations): boolean {
  return (
    registrations.tools.length > 0 ||
    registrations.commands.length > 0 ||
    registrations.unsubInterceptors.length > 0 ||
    registrations.unsubObservers.length > 0 ||
    registrations.unsubTurnContext.length > 0 ||
    registrations.messageTransformers.length > 0 ||
    registrations.toolOutputDecoratorDisposers.length > 0 ||
    // Process-level hooks count too: a failed release leaves them installed with no array entry.
    registrations.flush !== null ||
    registrations.exitFlush !== null ||
    registrations.exitFlushRef !== null
  );
}

/** Release every surface of the ledger best-effort; failed items stay in place for a retry. */
export function releaseExtensionRegistrations(
  registrations: ExtensionRegistrations,
  handlers: RegistrationReleaseHandlers
): void {
  let firstError: unknown;
  const fail = (error: unknown): void => {
    firstError ??= error;
  };
  const releaseItems = <T>(items: T[], release: (item: T) => void): T[] => {
    const remaining: T[] = [];
    // Snapshot: a disposer may remove itself from `items`; iterating the live array would skip
    // the next item and still clear its ledger entry.
    for (const item of [...items]) {
      try {
        release(item);
      } catch (error) {
        fail(error);
        remaining.push(item);
      }
    }
    return remaining;
  };
  // Clear in place rather than reassigning: the context closures reference the ledger arrays.
  const replace = <T>(target: T[], remaining: T[]): void => {
    target.length = 0;
    target.push(...remaining);
  };

  // Capture the count BEFORE replacing: afterwards it holds only failed removals, and checking it
  // would publish the catalog only when an unregister failed.
  const hadTools = registrations.tools.length > 0;
  replace(
    registrations.tools,
    releaseItems(registrations.tools, (name) => handlers.removeTool(name))
  );
  try {
    handlers.afterTools?.(hadTools);
  } catch (error) {
    fail(error);
  }

  replace(
    registrations.commands,
    releaseItems(registrations.commands, (name) => handlers.removeCommand(name))
  );
  replace(
    registrations.unsubInterceptors,
    releaseItems(registrations.unsubInterceptors, (unsub) => unsub())
  );
  replace(
    registrations.unsubObservers,
    releaseItems(registrations.unsubObservers, (unsub) => unsub())
  );
  replace(
    registrations.unsubTurnContext,
    releaseItems(registrations.unsubTurnContext, (unsub) => unsub())
  );
  replace(
    registrations.messageTransformers,
    releaseItems(registrations.messageTransformers, (ownerId) => handlers.clearMessageTransformer(ownerId))
  );
  replace(
    registrations.toolOutputDecoratorDisposers,
    releaseItems(registrations.toolOutputDecoratorDisposers, (dispose) => dispose())
  );

  // One flush per extension, and the sync one is registered process-wide too. Kept as one unit:
  // the hook and its ref are released together, and a throwing ref release leaves the ref for retry.
  try {
    registrations.flush = null;
    registrations.exitFlushRef?.();
    registrations.exitFlushRef = null;
  } catch (error) {
    fail(error);
  }
  registrations.exitFlush = null;

  if (firstError !== undefined) throw toError(firstError);
}
