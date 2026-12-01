/**
 * One token→char-unit conversion, and a prefix cut that never splits a code point.
 *
 * `read_file` used to multiply tokens by 4 and compare against `String.length` (UTF-16 units), while
 * the compaction estimator charges a non-ASCII character a full token. The two agreed for ASCII and
 * disagreed by 4x for CJK, so the same "remaining budget" meant two different amounts of context.
 * `CHARS_PER_TOKEN` is now defined once and `read_file` budgets in estimator units.
 *
 * The properties pinned here are the ones the seam depends on:
 *   1. `estimateCharUnits` charges 1 per ASCII unit and 4 per non-ASCII unit (astral = 2 units).
 *   2. `charUnitsForTokens` is the inverse conversion used by the tool budget.
 *   3. `charUnitsPrefixLength` returns a UTF-16 index whose prefix fits the budget, and whose next
 *      code point would not — and it never cuts between the halves of a surrogate pair.
 *
 * Run: pnpm --filter @codent/core run validate:token-char-units
 */

import assert from "node:assert/strict";

import { charUnitsForTokens, charUnitsPrefixLength, estimateCharUnits } from "../dist/dev.mjs";

// ---------------------------------------------------------------------------
// 1. Unit costs
// ---------------------------------------------------------------------------
assert.equal(estimateCharUnits(""), 0);
assert.equal(estimateCharUnits("abcd"), 4, "ASCII is one unit per character");
assert.equal(estimateCharUnits("你"), 4, "a CJK character is one token");
assert.equal(estimateCharUnits("你好"), 8, "…and two are two tokens");
// Astral: two UTF-16 code units, four units each — the conservative direction the estimator documents.
assert.equal(estimateCharUnits("😀"), 8);

assert.equal(charUnitsForTokens(0), 0);
assert.equal(charUnitsForTokens(10), 40);
assert.equal(charUnitsForTokens(-5), 0, "a negative budget cannot become a negative unit count");

// ---------------------------------------------------------------------------
// 2. Prefix cut: fits the budget, and never splits a surrogate pair
// ---------------------------------------------------------------------------
assert.equal(charUnitsPrefixLength("abcdef", 4), 4);
assert.equal(charUnitsPrefixLength("abcdef", 0), 0);
assert.equal(charUnitsPrefixLength("abcdef", 100), 6, "a budget past the end returns the whole string");

assert.equal(charUnitsPrefixLength("你好世界", 8), 2, "8 units is exactly two CJK characters");
assert.equal(charUnitsPrefixLength("你好世界", 7), 1, "…and one unit short is one character fewer");

assert.equal(charUnitsPrefixLength("😀", 7), 0, "half an astral character never fits");
assert.equal(charUnitsPrefixLength("a😀", 8), 1, "the emoji needs all 8 of its units");
assert.equal(charUnitsPrefixLength("a😀", 9), 3, "…and then the whole pair is taken");

// Invariant over a mixed sample: the cut is the longest prefix that fits, and cut at a code-point
// boundary (so slicing can never produce a lone surrogate).
for (const budget of [0, 1, 4, 5, 8, 9, 13, 20]) {
  const text = "ab你好😀cd";
  const end = charUnitsPrefixLength(text, budget);
  assert.ok(estimateCharUnits(text.slice(0, end)) <= budget, `prefix fits budget ${budget}`);
  assert.ok(!/[\uD800-\uDBFF]$/.test(text.slice(0, end)), `no dangling high surrogate at budget ${budget}`);
  if (end < text.length) {
    const next = String.fromCodePoint(text.codePointAt(end));
    assert.ok(
      estimateCharUnits(text.slice(0, end)) + estimateCharUnits(next) > budget,
      `the prefix is maximal at budget ${budget}`
    );
  }
}

console.log("token char-unit validation passed");
