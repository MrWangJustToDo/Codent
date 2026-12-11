/**
 * `TodoManager.update` — item identity.
 *
 * The list is rebuilt from the model's input on every `todo` call, and an item's `id` is preserved
 * so the UI can keep a row stable (keys, highlight, scroll position). Identity has to be consumed
 * ONE-TO-ONE: matching by `content` alone let two inputs with the same text (a model repeating a
 * line is common) both claim the same existing item, so the result carried a DUPLICATE id and the
 * two rows overwrote each other. Reordering must also keep identity, which is why the item at the
 * same index is preferred before a content match.
 *
 * Run: pnpm --filter @codent/core run validate:todo-manager
 */

import assert from "node:assert/strict";

import { TodoManager } from "../dist/dev.mjs";

const item = (content, extra = {}) => ({ content, status: "pending", priority: "medium", ...extra });
const ids = (manager) => manager.getItems().map((entry) => entry.id);

// --- a repeated line gets its own id ---------------------------------------
{
  const manager = new TodoManager();
  manager.update([item("write the parser"), item("write the tests")], "t");
  const [parserId, testsId] = ids(manager);
  assert.notEqual(parserId, testsId);

  // The same text twice: the second must NOT inherit the first's identity.
  manager.update([item("write the parser"), item("write the parser")], "t");
  const repeated = ids(manager);
  assert.equal(repeated.length, 2);
  assert.notEqual(repeated[0], repeated[1], "two rows with the same text carry two different ids");
  assert.equal(repeated[0], parserId, "the first keeps its identity");
}

// --- reordering keeps identity ---------------------------------------------
{
  const manager = new TodoManager();
  manager.update([item("a"), item("b"), item("c")], "t");
  const [a, b, c] = ids(manager);

  manager.update([item("c"), item("a"), item("b")], "t");
  assert.deepEqual(ids(manager), [c, a, b], "a reordered list keeps every id");
}

// --- content match still survives a shift without a reorder ----------------
{
  const manager = new TodoManager();
  manager.update([item("a"), item("b"), item("c")], "t");
  const [, b, c] = ids(manager);

  // `a` is gone: `b` and `c` move up one index, so the index shortcut misses and the content match
  // is what preserves them (a removal must not renumber the survivors).
  manager.update([item("b"), item("c")], "t");
  assert.deepEqual(ids(manager), [b, c]);
}

// --- an unchanged list is idempotent ---------------------------------------
{
  const manager = new TodoManager();
  manager.update([item("a"), item("b")], "t");
  const first = ids(manager);
  const firstCreatedAt = manager.getItems().map((entry) => entry.createdAt);
  manager.update([item("a"), item("b")], "t");
  assert.deepEqual(ids(manager), first, "resubmitting the same list keeps the ids");
  assert.deepEqual(
    manager.getItems().map((entry) => entry.createdAt),
    firstCreatedAt,
    "…and their creation times (only `updatedAt` moves)"
  );
}

// --- status/priority edits keep the id, content edits do not ----------------
{
  const manager = new TodoManager();
  manager.update([item("a")], "t");
  const [id] = ids(manager);

  manager.update([item("a", { status: "in_progress", priority: "high" })], "t");
  assert.deepEqual(ids(manager), [id], "a status/priority change is the same item");

  manager.update([item("a, reworded")], "t");
  assert.notEqual(ids(manager)[0], id, "a content change is a new item");
}

// --- trimming is part of the identity --------------------------------------
{
  const manager = new TodoManager();
  manager.update([item("  padded  ")], "t");
  const stored = manager.getItems()[0];
  assert.equal(stored.content, "padded", "content is stored trimmed");
  manager.update([item("padded")], "t");
  assert.equal(ids(manager)[0], stored.id, "trailing whitespace does not mint a new id");
}

console.log("todo-manager validation passed");
