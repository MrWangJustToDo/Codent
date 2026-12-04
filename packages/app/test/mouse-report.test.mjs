/**
 * Validates the mouse-report recogniser the app's input stream runs through.
 *
 * The regression this guards: `@my-react/react-terminal` has no mouse parser, so a report reaches an
 * input handler as *text* with the leading `ESC` stripped. The panel claims the mouse while it owns
 * the screen (`alternate-screen.ts`), and a tick that lands after `Esc` — the mode switch is
 * asynchronous, the terminal may already have queued the sequence — was typed into the prompt as
 * `[<64;37;19M`. Recognising the shape is what keeps that out of every surface.
 *
 * Run: node packages/app/test/mouse-report.test.mjs
 */
import assert from "node:assert/strict";

import { createMouseReportFilter } from "../dist/utils/mouse-report-filter.mjs";
import {
  isIncompleteMouseReport,
  isMouseReport,
  isMouseReportTail,
  parseMouseReport,
  parseMouseReports,
  wheelDirection,
} from "../dist/utils/mouse-report.mjs";

// Wheel up / down in SGR: buttons 64 and 65, which is what a modern terminal reports.
assert.deepEqual(parseMouseReport("[<64;10;5M"), { button: 64, column: 10, row: 5, release: false });
assert.deepEqual(parseMouseReport("[<65;10;5M"), { button: 65, column: 10, row: 5, release: false });
// Horizontal wheel (a trackpad swipe) is 66/67.
assert.deepEqual(parseMouseReport("[<66;1;1M"), { button: 66, column: 1, row: 1, release: false });
// Left button press and release: press uses `M`, release `m`.
assert.deepEqual(parseMouseReport("[<0;3;7M"), { button: 0, column: 3, row: 7, release: false });
assert.deepEqual(parseMouseReport("[<0;3;7m"), { button: 0, column: 3, row: 7, release: true });
// The renderer strips one `ESC`; a host that does not must still be recognised.
assert.deepEqual(parseMouseReport("\u001b[<64;10;5M"), { button: 64, column: 10, row: 5, release: false });
// Modifier bits ride in the button code (shift=4, meta=8, ctrl=16): still a wheel, still that way.
assert.equal(wheelDirection(parseMouseReport("[<68;2;2M")), "up", "shift+wheel is still wheel-up");

// The legacy X10 form decodes to the same codes: `[M` + (button+32, col+32, row+32). A terminal that
// ignores `?1006h` keeps sending this, and the preview has to stay scrollable there.
assert.deepEqual(parseMouseReport('[M`"!'), { button: 64, column: 2, row: 1, release: false });
assert.deepEqual(parseMouseReport('[Ma"!'), { button: 65, column: 2, row: 1, release: false });
assert.equal(wheelDirection(parseMouseReport('[M`"!')), "up", "the legacy notch scrolls like the SGR one");

// Direction: the wheel bit marks the axis, the low two bits say which way.
assert.equal(wheelDirection(parseMouseReport("[<64;1;1M")), "up");
assert.equal(wheelDirection(parseMouseReport("[<65;1;1M")), "down");
assert.equal(wheelDirection(parseMouseReport("[<66;1;1M")), "left");
assert.equal(wheelDirection(parseMouseReport("[<67;1;1M")), "right");
assert.equal(wheelDirection(parseMouseReport("[<0;1;1M")), null, "a click is not a scroll");
assert.equal(wheelDirection(parseMouseReport("[<3;1;1m")), null, "a release is not a scroll");

// Everything else is a key, not a report — including the near misses a prefix-only test would pass.
for (const input of ["", "r", "[", "]", "[<", "[<64", "[<64;10", "[<64;10;5", "[<64;10;5X", "x<64;10;5M"]) {
  assert.equal(parseMouseReport(input), null, `${JSON.stringify(input)} is not a report`);
  assert.equal(isMouseReport(input), false, `${JSON.stringify(input)} must reach the keybindings`);
}

// A fast spin puts several notches in one read, and the renderer hands the chunk over as one string.
assert.equal(isMouseReport("[<64;1;1M[<64;1;1M[<65;1;1M"), true, "a multi-notch chunk is still all reports");
assert.equal(isMouseReport("[M !![M !!"), true, "…and the legacy form repeats the same way");
// But a real key in the same chunk is not swallowed with it: the match is anchored at both ends.
assert.equal(isMouseReport("[<64;1;1Mr"), false, "a chunk ending in a key is not dropped wholesale");

// The exact chunk that reached the prompt: five notches in one read, and the renderer strips only the
// FIRST `ESC` — so every later report still carries its own. Matching “one optional leading ESC” was
// the bug: it recognised the single-report chunk and let the burst through as text.
const burst = "\u001b[<64;18;16M\u001b[<64;18;16M\u001b[<64;18;16M\u001b[<64;18;16M\u001b[<64;18;16M";
assert.equal(isMouseReport(burst), true, "a burst chunk is dropped as a whole");
assert.equal(parseMouseReports(burst).length, 5, "…and every notch in it is decoded");
const halfStripped = burst.slice(1);
assert.equal(isMouseReport(halfStripped), true, "the renderer's one stripped ESC does not hide the rest");
assert.equal(parseMouseReports(halfStripped).length, 5);
assert.equal(parseMouseReports("[M`!!\u001b[M`!!").length, 2, "the legacy burst decodes the same way");
assert.deepEqual(parseMouseReports("r"), [], "a key decodes to nothing");

// A report cut short by a read boundary: the numeric SGR prefix is recognisable, and guessing is
// limited to it — dropping `[M` would eat real typing.
assert.equal(isIncompleteMouseReport("[<64;37"), true);
assert.equal(isIncompleteMouseReport("[<"), true);
assert.equal(isIncompleteMouseReport("[<64;37;19"), true);
assert.equal(isIncompleteMouseReport("[M"), false, "the legacy prefix is a plausible keystroke");
assert.equal(isIncompleteMouseReport("[<64;37;19M"), false, 'a complete report is not "incomplete"');
assert.equal(isIncompleteMouseReport("r"), false);

console.log("mouse-report validation passed");

// ============================================================================
// The input layer's filter
// ============================================================================
// A whole report never reaches a handler.
{
  const filter = createMouseReportFilter();
  assert.equal(filter.drop("[<64;37;19M"), true, "a whole report is dropped");
  assert.equal(filter.drop("r"), false, "…and the next real key is not");
}

// The reported leak: a burst chunk (five notches, one read) — dropped whole, no tail armed.
{
  const filter = createMouseReportFilter();
  assert.equal(filter.drop(burst), true, "a burst chunk is dropped");
  assert.equal(filter.drop(halfStripped), true, "…and so is the renderer's half-stripped form");
  assert.equal(filter.drop("r"), false, "a burst chunk arms no tail, so the next key arrives");
}
// A report split across two reads: the first half is recognised, and the remainder is dropped as
// soon as it lands — this is the shape that left `[<64;37;19M` in the prompt after `Esc`.
{
  const filter = createMouseReportFilter();
  assert.equal(filter.drop("[<64;37"), true, "a truncated report is dropped");
  assert.equal(filter.drop(";19M"), true, "…and so is its remainder");
  assert.equal(filter.drop("r"), false, "the filter is spent after one remainder");
}

// A tail that is not report-shaped means the split was not a report after all: nothing was in flight,
// so a keystroke right after an abandoned prefix still arrives.
{
  const filter = createMouseReportFilter();
  filter.drop("[<64");
  assert.equal(filter.drop("ab"), false, "a non-report chunk ends the guess instead of being eaten");
}

// Repeated reports in one read: dropped together, without arming a tail.
{
  const filter = createMouseReportFilter();
  assert.equal(filter.drop("[<64;1;1M[<65;1;1M"), true);
  assert.equal(filter.drop("x"), false, "a multi-report chunk does not swallow the next key");
}

// `reset` (a surface change) forgets a pending tail rather than eating the first key of the next one.
{
  const filter = createMouseReportFilter();
  filter.drop("[<64;37");
  filter.reset();
  assert.equal(filter.drop("5"), false, "reset disarms the tail");
}

// The remainder predicate is narrow on purpose: only digits, separators and the terminator.
for (const tail of [";19M", "M", "m", "5", ";"]) {
  assert.equal(isMouseReportTail(tail), true, `${JSON.stringify(tail)} could be a report's tail`);
}
for (const notTail of ["", "r", "ab", "19m ", "M["]) {
  assert.equal(isMouseReportTail(notTail), false, `${JSON.stringify(notTail)} is not a report's tail`);
}

console.log("mouse-report filter validation passed");
