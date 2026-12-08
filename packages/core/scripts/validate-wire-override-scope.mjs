/**
 * Scope of the multimodal wire override: a TURN fact, not a per-attempt one.
 *
 * `runStreamWithRecovery` runs once per TOOL PHASE (the chat pump calls `executeStream` in a loop),
 * while the capability drop set is a decision for the whole turn. Clearing the set in the recovery
 * entry made every phase re-send the media that the previous phase had just had rejected, then pay
 * for another widened retry — once per phase. `resetWireOverride()` therefore clears only the
 * attempt-scoped continuation flag; `resetWireOverrideForTurn()` (called by the pump before its
 * first model call) clears the drop set too.
 *
 * Cases:
 * 1. A widened drop set survives the per-attempt reset (the tool phase boundary).
 * 2. The per-attempt reset still clears the continuation flag (max_tokens is per attempt).
 * 3. The turn boundary clears both, so a strip armed by an older turn — or an older model — cannot
 *    leak into the next one.
 *
 * Run: pnpm --filter @codent/core run validate:wire-override-scope
 */

import assert from "node:assert/strict";

import { RunCoordinator } from "../dist/dev.mjs";

const run = new RunCoordinator();

// 1 + 2. The widened set (armed after a multimodal rejection) is per TURN; only the attempt-scoped
// continuation flag may be cleared between tool phases.
run.setWireDropPartTypes(new Set(["image", "audio"]));
run.setWireContinuationArmed(true);
run.resetWireOverride();
assert.deepEqual(
  [...(run.getWireDropPartTypes() ?? [])].sort(),
  ["audio", "image"],
  "a per-attempt reset must keep the turn's widened drop set (otherwise every phase re-sends it)"
);
assert.equal(run.isWireContinuationArmed(), false, "the continuation prompt is attempt-scoped and is cleared");

// 3. The turn boundary is the only owner of the drop set.
run.setWireDropPartTypes(new Set(["image"]));
run.setWireContinuationArmed(true);
run.resetWireOverrideForTurn();
assert.equal(run.getWireDropPartTypes(), null, "a new turn must start with no inherited strip");
assert.equal(run.isWireContinuationArmed(), false, "…and no inherited continuation");

// A no-op reset is still a no-op: the pump calls it on every turn, including the first.
run.resetWireOverrideForTurn();
assert.equal(run.getWireDropPartTypes(), null, "resetting an already-clean turn stays clean");

// A session switch abandons the run (and its model): the new session must not inherit the strip.
run.setWireDropPartTypes(new Set(["image"]));
run.resetRunState();
assert.equal(run.getWireDropPartTypes(), null, "a new session drops the previous wire decision");

console.log("wire override scope validation passed");
