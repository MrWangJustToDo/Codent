/**
 * `/rename` and the auto-title receipt must describe the WRITE, not the intent.
 *
 * Both paths mutate the in-memory name and then persist. `persistSessionNow()` refuses while a
 * session switch is in flight (the write would be filed under the target), so an unconditional
 * `ok: true` told the user the rename worked while disk kept the old name — and the in-memory
 * override made the panel show it until the next resume put the stale title back.
 *
 * Run: pnpm --filter @codent/core run validate:session-rename-persist
 */

import assert from "node:assert/strict";

import { applySessionRename } from "../dist/dev.mjs";

/** The slice of `ManagedAgent` the rename path touches. */
function fakeManaged({ name = "old name", persist, current = true }) {
  const events = [];
  const displayNames = [];
  const session = { id: "ses-1", name };
  const managed = {
    session,
    events,
    displayNames,
    getSessionData: () => session,
    setDisplayName: (next) => {
      displayNames.push(next);
      session.name = next;
    },
    // The epoch guard: `current` says whether this rename still owns the live session when the
    // (awaited) write resolves. A switch during the write flips it.
    captureEpoch: () => ({ isCurrent: () => current }),
    persistSessionNow: persist,
    emitEvent: (type, payload) => events.push({ type, payload }),
  };
  return managed;
}

// --- the write lands: the receipt is ok and the name is the trimmed one ------
{
  const managed = fakeManaged({ persist: async () => true });
  const result = await applySessionRename(managed, "  renamed  ");
  assert.deepEqual(result, { ok: true, name: "renamed" });
  assert.equal(managed.session.name, "renamed");
  assert.deepEqual(managed.events.at(-1), { type: "session:title", payload: { ok: true, name: "renamed" } });
}

// --- the write is refused: the receipt AND the in-memory name agree ----------
{
  const managed = fakeManaged({ persist: async () => false });
  const result = await applySessionRename(managed, "another name");

  assert.equal(result.ok, false, "a rename that could not be written is a failure");
  assert.match(result.error, /could not be saved/);
  assert.equal(managed.session.name, "old name", "the in-memory name is rolled back with the receipt");
  assert.deepEqual(
    managed.events.at(-1),
    { type: "session:title", payload: { ok: false, error: "the session could not be saved" } },
    "the timeline records the failure, not a success"
  );
}

// --- an empty (or whitespace-only) name is refused before any write -----------
{
  let persisted = 0;
  const managed = fakeManaged({
    persist: async () => {
      persisted++;
      return true;
    },
  });
  assert.deepEqual(await applySessionRename(managed, "   "), { ok: false, error: "Name is required" });
  assert.equal(persisted, 0, "nothing is written for an empty name");
  assert.equal(managed.session.name, "old name");
}

// --- a switch during the write: the disk keeps THIS session's name, -----------
// --- but the display name and the event belong to the TARGET ------------------
{
  // `/rename foo` while `/resume` unloads → loads. `persistSessionNow()` returns false (the switch
  // refuses the write), and by the time it resolves the target session owns the live display name:
  // writing the leaving session's old name over it made the panel and `SessionData` disagree.
  const managed = fakeManaged({ persist: async () => false, current: false });
  const before = managed.displayNames.length;

  const result = await applySessionRename(managed, "renamed during a switch");

  assert.equal(result.ok, false, "the rename did not land");
  assert.equal(managed.session.name, "old name", "the leaving session's own record is rolled back");
  assert.equal(
    managed.displayNames.length,
    before + 1,
    "exactly one display write (the optimistic one) — the rollback does not touch the target"
  );
  assert.deepEqual(managed.events, [], "no session:title row is filed against the target session");
}

// --- a write that landed on ANOTHER session is not this rename ------------------
// `persistSessionNow()` builds its input from the CURRENT host, so a switch during the await saves
// the target's file. The receipt described intent, not the file this rename was about.
{
  const managed = fakeManaged({ persist: async () => true, current: false });
  const result = await applySessionRename(managed, "left behind");

  assert.equal(result.ok, false, "persisting someone else's session is not a successful rename");
  assert.equal(managed.session.name, "old name");
  assert.deepEqual(managed.events, [], "no session:title row is claimed for it");
}

console.log("session-rename-persist validation passed");
