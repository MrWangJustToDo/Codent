/**
 * Validates generateId collision avoidance.
 *
 * Run: pnpm --filter @codent/core run validate:generate-id
 */
import assert from "node:assert/strict";

import {
  createSequentialIdGenerator,
  generateId,
  generateInstanceToken,
  generateShortId,
  resetGeneratedIdsForTesting,
} from "../dist/dev.mjs";

resetGeneratedIdsForTesting();

const a = generateId("subagent");
const b = generateId("subagent");
assert.notEqual(a, b);
assert.ok(a.startsWith("subagent_"));
assert.ok(b.startsWith("subagent_"));
assert.match(a, /^subagent_[a-z0-9]+_[a-z0-9]{6}$/, "generateId format is prefix_timestamp_random");

const taken = new Set([a]);
// Force exists to reject until we get a fresh id
let calls = 0;
const withExists = generateId("subagent", {
  exists: (id) => {
    calls += 1;
    return taken.has(id);
  },
});
assert.notEqual(withExists, a);
assert.ok(withExists.startsWith("subagent_"));
assert.ok(calls >= 1);

// Sequential ids carry a per-generator token after the 4-character base36 counter.
const seqA = createSequentialIdGenerator("log");
const seqB = createSequentialIdGenerator("log");
const s1 = seqA();
const s2 = seqA();
assert.match(s1, /^log_[a-z0-9]+_[0-9a-z]{4}_[0-9a-z]{6}$/, "sequential format includes timestamp, counter, token");
assert.match(s2, /^log_[a-z0-9]+_[0-9a-z]{4}_[0-9a-z]{6}$/);
assert.notEqual(s1, s2, "counter advances within one generator");
assert.match(seqB(), /^log_[a-z0-9]+_[0-9a-z]{4}_[0-9a-z]{6}$/, "separate generator keeps the same format");

// Math.random() === 0 has an empty base-36 fractional part; tokens must stay non-empty (fallback entropy).
{
  resetGeneratedIdsForTesting();
  const originalRandom = Math.random;
  Math.random = () => 0;
  try {
    const zeroA = generateId("zero");
    const zeroB = generateId("zero");
    assert.match(zeroA, /^zero_[a-z0-9]+_[0-9a-z]{6}$/, "generateId stays well-formed at Math.random()=0");
    assert.notEqual(zeroA, zeroB, "fallback entropy keeps zero-random ids distinct");
    assert.equal(zeroA.split("_").at(-1), "000001", "first fallback token uses the padded counter");
    assert.equal(zeroB.split("_").at(-1), "000002", "fallback counter advances");
    const short = generateShortId();
    assert.equal(short.length, 6, "generateShortId returns a 6-char token");
    assert.match(short, /^[0-9a-z]{6}$/);
    assert.equal(short, "000003", "every short draw advances the fallback counter");
    const seqZeroA = createSequentialIdGenerator("log")();
    const seqZeroB = createSequentialIdGenerator("log")();
    assert.match(seqZeroA, /^log_[a-z0-9]+_0000_[0-9a-z]{6}$/, "sequential process token is non-empty");
    assert.notEqual(
      seqZeroA.split("_").at(-1),
      seqZeroB.split("_").at(-1),
      "separate generators draw independent fallback process tokens"
    );
  } finally {
    Math.random = originalRandom;
  }
}

// Math.random() === 0.5 produces only one base-36 digit per draw; the fallback must keep the drawn
// random suffix AND the advancing counter (the old prepend-then-slice kept only the counter).
{
  resetGeneratedIdsForTesting();
  const originalRandom = Math.random;
  Math.random = () => 0.5;
  try {
    const halfA = generateShortId();
    const halfB = generateShortId();
    assert.equal(halfA.length, 6, "short token keeps fixed width at 0.5");
    assert.match(halfA, /^[0-9a-z]{6}$/);
    assert.ok(halfA.endsWith("iii"), `drawn random suffix is preserved (got ${halfA})`);
    assert.ok(halfB.endsWith("iii"), `second draw preserves its random suffix (got ${halfB})`);
    assert.notEqual(halfA, halfB, "counter keeps short-fallback tokens distinct");
    assert.equal(halfA.slice(0, 3), "001", "counter fills the missing width before the random part");
    assert.equal(halfB.slice(0, 3), "002");
    const halfId = generateId("half");
    assert.match(halfId, /^half_[a-z0-9]+_003iii$/, "generateId keeps the random suffix with fallback prefix");
    const halfId2 = generateId("half");
    assert.notEqual(halfId, halfId2);

    // resetGeneratedIdsForTesting resets fallback entropy too (deterministic from 001 again).
    resetGeneratedIdsForTesting();
    assert.equal(generateShortId(), halfA, "reset restores fallback entropy to its initial counter");
  } finally {
    Math.random = originalRandom;
  }
}

resetGeneratedIdsForTesting();

// Instance tokens share the random-token fallback and keep a fixed timestamp-random format.
{
  const tokenA = generateInstanceToken();
  const tokenB = generateInstanceToken();
  assert.match(tokenA, /^[a-z0-9]+-[0-9a-z]{10}$/, "instance token is timestamp-random");
  assert.notEqual(tokenA, tokenB, "consecutive instance tokens differ");
  resetGeneratedIdsForTesting();
  const originalRandom = Math.random;
  Math.random = () => 0;
  try {
    const zeroTokenA = generateInstanceToken();
    const zeroTokenB = generateInstanceToken();
    assert.match(zeroTokenA, /^[a-z0-9]+-[0-9a-z]{10}$/, "zero-random instance token stays well-formed");
    assert.notEqual(zeroTokenA.split("-")[1], zeroTokenB.split("-")[1], "zero-random instance tails advance");
  } finally {
    Math.random = originalRandom;
  }
  resetGeneratedIdsForTesting();
}

console.log("generate-id validation passed");
