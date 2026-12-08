/**
 * Per-instance registration ledger helpers.
 *
 * Every `ctx.register*` disposer removes itself from the ledger it was pushed into. A registration
 * the extension retires itself must not stay in that ledger: `hasLiveArtifacts()` would stay true
 * forever, so the "already disabled" fast path never ran and every disable did a full teardown
 * round. That rule was copied into five disposers (interceptor, context provider, two event
 * registrations and the UI subscription) before this helper — one definition, so the next `register*`
 * cannot get it slightly wrong.
 */

/** Drop a disposer from the ledger it was registered into (no-op when already gone). */
export function detachRegistration(list: Array<() => void> | undefined, unsub: () => void): void {
  if (!list) return;
  const index = list.indexOf(unsub);
  if (index >= 0) list.splice(index, 1);
}
