/**
 * Validates LiteDiff pure helpers (patch parsing, hunk collapse, truncation,
 * side-aware syntax highlighting).
 *
 * Run: node packages/app/test/lite-diff.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const { createLiteDiff, parsePatchRows, LITE_DIFF_MAX_LINES } = await import("../dist/utils/lite-diff.mjs");
const { highlightLines, highlightDiffRows } = await import("../dist/utils/lite-diff-highlight.mjs");

const oldFile = ["a", "b", "c", "d", "e", "f", "g", "h"].join("\n");
const newFile = ["a", "b", "c", "D", "e", "f", "g", "X", "Y"].join("\n");

// Basic parse: rows carry correct line numbers and +/- markers.
{
  const { rows, additions, deletions } = createLiteDiff(oldFile, newFile);
  assert.equal(additions, 3); // D, X, Y
  assert.equal(deletions, 2); // d, h (h replaced by X/Y block)
  const adds = rows.filter((r) => r.type === "add").map((r) => r.text);
  assert.deepEqual(adds, ["D", "X", "Y"]);
  const dels = rows.filter((r) => r.type === "del").map((r) => r.text);
  assert.deepEqual(dels, ["d", "h"]);
  // hunk context anchors line numbers (equal until the two files diverge)
  const ctx = rows.filter((r) => r.type === "context");
  assert.ok(ctx.every((r) => typeof r.oldLine === "number" && typeof r.newLine === "number"));
  assert.equal(ctx[0].oldLine, ctx[0].newLine);
}

// Gap collapse: a long untouched middle is hidden behind a gap marker.
{
  const lines = Array.from({ length: 40 }, (_, i) => `line${i}`);
  const modified = [...lines];
  modified[0] = "changed0";
  modified[39] = "changed39";
  const { rows } = createLiteDiff(lines.join("\n"), modified.join("\n"));
  const gaps = rows.filter((r) => r.type === "gap");
  assert.equal(gaps.length, 1);
  const firstAddIdx = rows.findIndex((r) => r.type === "add");
  assert.ok(firstAddIdx > 0, "first hunk comes first");
  const lastAdd = [...rows].reverse().find((r) => r.type === "add");
  assert.equal(lastAdd?.text, "changed39");
  const lastDel = [...rows].reverse().find((r) => r.type === "del");
  assert.equal(lastDel?.text, "line39");
}

// Truncation: maxLines caps rows and reports hidden count.
{
  const lines = Array.from({ length: 40 }, (_, i) => `line${i}`);
  const modified = [...lines];
  modified[0] = "changed0";
  modified[39] = "changed39";
  const { rows, hidden } = createLiteDiff(lines.join("\n"), modified.join("\n"), { maxLines: 5 });
  assert.equal(rows.length, 5);
  assert.ok(hidden > 0);
}

// The DEFAULT cap is a shared constant, not a literal that only happens to agree.
// A preview is the change's shape, not its contents: 40 rows is taller than a common
// 24-row terminal, so one `edit_file` row could fill the whole viewport.
{
  const lines = Array.from({ length: 100 }, (_, i) => `line${i}`);
  const modified = lines.map((l) => `${l}!`);
  const omitted = createLiteDiff(lines.join("\n"), modified.join("\n"));
  assert.equal(omitted.rows.length, LITE_DIFF_MAX_LINES);
  assert.equal(LITE_DIFF_MAX_LINES, 20);
  // The component default must be the same constant, so a call site that omits `maxLines`
  // cannot silently fall back to a different cap than the pipeline's. Checked against the
  // source because `LiteDiff` is bundled (no per-module dist entry to import).
  const componentSource = readFileSync(new URL("../src/components/LiteDiff.tsx", import.meta.url), "utf8");
  assert.match(componentSource, /maxLines = LITE_DIFF_MAX_LINES/, "component default is a literal again");
}

// Identical content → no rows, no additions.
{
  const { rows, additions, deletions } = createLiteDiff(oldFile, oldFile);
  assert.equal(rows.length, 0);
  assert.equal(additions, 0);
  assert.equal(deletions, 0);
}

// New file: everything is an addition → single-column gutter ("add").
{
  const { rows, additions, deletions, columns } = createLiteDiff("", "one\ntwo");
  assert.equal(deletions, 0);
  assert.equal(additions, 2);
  assert.equal(columns, "add");
  assert.deepEqual(
    rows.filter((r) => r.type === "add").map((r) => r.text),
    ["one", "two"]
  );
}

// Deleted file: everything is a deletion → single-column gutter ("del").
{
  const { rows, additions, deletions, columns } = createLiteDiff("one\ntwo", "");
  assert.equal(additions, 0);
  assert.equal(deletions, 2);
  assert.equal(columns, "del");
  assert.deepEqual(
    rows.filter((r) => r.type === "del").map((r) => r.text),
    ["one", "two"]
  );
}

// Mixed edits keep both line-number columns.
{
  const { columns } = createLiteDiff(oldFile, newFile);
  assert.equal(columns, "both");
}

// New file ending with newline: jsdiff appends a phantom trailing empty
// context row (oldLine counter stuck at 0 → renders as "0 12"). It must be
// dropped and the last row must be the final added line.
{
  const { rows, columns } = createLiteDiff("", "const a = 1;\n");
  assert.equal(columns, "add");
  assert.ok(rows.length > 0);
  const last = rows[rows.length - 1];
  assert.equal(last.type, "add");
  assert.equal(last.newLine, 1);
  assert.ok(
    rows.every((r) => r.type === "gap" || r.oldLine !== 0),
    "no oldLine 0 ghost rows"
  );
}

// Hunk-region highlighting: text round-trips per line.
{
  const lines = ["const a = 1;", "const b = a + 2;", "// done"];
  const segs = highlightLines(lines, "typescript");
  assert.equal(segs.length, 3);
  assert.ok(segs.every((s) => Array.isArray(s) && s.length > 0));
  const roundTripped = segs.map((s) => s.map((seg) => seg.text).join(""));
  assert.deepEqual(roundTripped, lines);
}

// Hunk-region highlighting keeps cross-line tokens colored: the block comment
// spans two lines, so the continuation line must carry hljs-comment classes
// (per-line highlighting would tokenize it as plain code).
{
  const lines = ["const a = 1;", "/* start", "end */ const b = a;"];
  const segs = highlightLines(lines, "typescript");
  const lastLineClasses = segs[2].flatMap((s) => s.classes ?? []);
  assert.ok(lastLineClasses.includes("hljs-comment"), `comment spans lines: ${lastLineClasses}`);
}

// Degradation: no language → all undefined; embedded newlines and huge
// regions fall back to per-line highlighting.
{
  assert.deepEqual(highlightLines(["x"], undefined), [undefined]);
  assert.deepEqual(highlightLines([], "typescript"), []);
  const embedded = highlightLines(["const a = 1;\nconst b = 2;"], "typescript");
  assert.equal(embedded.length, 1);
  const huge = highlightLines(
    Array.from({ length: 200 }, (_, i) => `const v${i} = ${i};`),
    "typescript"
  );
  assert.equal(huge.length, 200);
  assert.ok(huge.every((s) => Array.isArray(s)));
}

// Gap rows split regions; region boundaries align with row indices.
{
  const lines = Array.from({ length: 40 }, (_, i) => `const v${i} = ${i};`);
  const modified = [...lines];
  modified[0] = "const changed0 = 0;";
  modified[39] = "const changed39 = 39;";
  const { rows } = createLiteDiff(lines.join("\n"), modified.join("\n"));
  assert.ok(
    rows.some((r) => r.type === "gap"),
    "fixture produces a gap row"
  );
}

// Trailing newline on both sides also produces a trailing empty context row;
// only real in-file blank lines (middle) survive.
{
  const { rows } = createLiteDiff("x\n\ny\n", "x\n\nz\n");
  const last = rows[rows.length - 1];
  assert.notEqual(last.type, "context");
  assert.equal(last.text, "z");
  const blankMiddle = rows.filter((r) => r.type === "context" && r.text === "");
  assert.equal(blankMiddle.length, 1, "real blank line inside the file stays");
}

// Empty content pair → zero rows without invoking the diff engine.
{
  const { rows } = createLiteDiff("", "");
  assert.equal(rows.length, 0);
}

// parsePatchRows ignores file headers and hunk prelude.
{
  const patch = ["--- a/f.ts", "+++ b/f.ts", "@@ -2,3 +2,3 @@", " ctx", "-old", "+new", " ctx2"].join("\n");
  const rows = parsePatchRows(patch);
  assert.deepEqual(
    rows.map((r) => [r.type, r.text, r.oldLine, r.newLine]),
    [
      ["context", "ctx", 2, 2],
      ["del", "old", 3, undefined],
      ["add", "new", undefined, 3],
      ["context", "ctx2", 4, 4],
    ]
  );
}

// ============================================================================
// Side-aware diff highlighting (highlightDiffRows)
// ============================================================================

const joinLines = (lines) => lines.join("\n");

/** Classes of the row matching `type` + `text` (fixtures keep both unique). */
const classesFor = (rows, segs, type, text) => {
  const idx = rows.findIndex((row) => row.type === type && row.text === text);
  assert.ok(
    idx >= 0,
    `row ${type} ${JSON.stringify(text)} missing: ${rows.map((r) => `${r.type}:${r.text}`).join(" | ")}`
  );
  return (segs[idx] ?? []).flatMap((segment) => segment.classes ?? []);
};

// Both sides used to share one tokenizer pass with the +/- markers stripped, so a
// `/*` removed on the old side swallowed the added lines after it: an added
// `const x = 2;` rendered as a comment. Each side is now tokenized separately, and
// context rows take the new side (post-edit truth).
{
  const oldFile = joinLines(["/*", " * doc", " */", "const x = 1;"]);
  const newFile = joinLines(["const x = 2;", " * doc", " */", "const x = 3;"]);
  const { rows } = createLiteDiff(oldFile, newFile, { maxLines: Infinity });
  const segs = highlightDiffRows(rows, oldFile, newFile, "typescript");

  assert.ok(classesFor(rows, segs, "del", "/*").includes("hljs-comment"), "removed opener is a comment");
  const addedClasses = classesFor(rows, segs, "add", "const x = 2;");
  assert.ok(addedClasses.length > 0, "added code is tokenized");
  assert.ok(
    !addedClasses.includes("hljs-comment"),
    `added code inherited the removed comment: ${addedClasses.join(",")}`
  );
  // The opener is gone on the new side, so that shared line is no longer a comment.
  assert.ok(!classesFor(rows, segs, "context", " * doc").includes("hljs-comment"));
}

// Pre-roll: LiteDiff keeps 1 line of context, so a region normally starts *inside* a
// block comment. The same side's preceding lines are fed to the tokenizer (and then
// dropped), which is what keeps the comment body colored.
{
  const oldFile = joinLines([
    "function a() {",
    "  /*",
    "   * alpha",
    "   * beta",
    "   * old note",
    "   * tail",
    "   */",
    "  return 1;",
    "}",
  ]);
  const newFile = oldFile.replace("   * old note", "   * new note");
  const { rows } = createLiteDiff(oldFile, newFile, { maxLines: Infinity });
  const segs = highlightDiffRows(rows, oldFile, newFile, "typescript");

  for (const text of ["   * beta", "   * old note", "   * new note", "   * tail"]) {
    assert.ok(
      classesFor(rows, segs, rows.find((r) => r.text === text).type, text).includes("hljs-comment"),
      `${JSON.stringify(text)} stays inside the comment`
    );
  }
}

// The pre-roll is bounded on purpose: a construct opened far above the hunk stays
// unseen (no color) instead of paying a whole-file tokenize. The full renderer
// (`@git-diff-view`) is the one that tokenizes entire files.
{
  const lines = Array.from({ length: 300 }, (_, i) => (i === 0 ? "/*" : ` * line${i}`));
  lines.push(" */");
  const modified = [...lines];
  modified[250] = " * changed";
  const oldFile = joinLines(lines);
  const newFile = joinLines(modified);
  const { rows } = createLiteDiff(oldFile, newFile, { maxLines: Infinity });
  const segs = highlightDiffRows(rows, oldFile, newFile, "typescript");

  const addedClasses = classesFor(rows, segs, "add", " * changed");
  assert.ok(
    !addedClasses.includes("hljs-comment"),
    `pre-roll must stay bounded (added 190 lines of context?): ${addedClasses.join(",")}`
  );
}

// Whole-file addition: only the new side exists, and a comment still spans rows.
{
  const newFile = joinLines(["/* start", " * body", " */", "const a = 1;"]);
  const { rows, columns } = createLiteDiff("", newFile, { maxLines: Infinity });
  assert.equal(columns, "add");
  const segs = highlightDiffRows(rows, "", newFile, "typescript");
  assert.ok(classesFor(rows, segs, "add", " * body").includes("hljs-comment"), "comment body spans rows");
}

// Round-trip: pre-roll slicing must not shift, drop or duplicate a row's characters.
{
  const oldFile = joinLines([
    "const head = 1;",
    "/*",
    " * keep",
    " * drop me",
    " */",
    "const tail = oldTail;",
    "function gone() {}",
  ]);
  const newFile = joinLines(["const head = 1;", "/*", " * keep", " */", "const tail = newTail;"]);
  const { rows } = createLiteDiff(oldFile, newFile, { maxLines: Infinity });
  const segs = highlightDiffRows(rows, oldFile, newFile, "typescript");

  assert.equal(segs.length, rows.length);
  rows.forEach((row, i) => {
    assert.ok(Array.isArray(segs[i]), `row ${i} (${row.type}) is highlighted`);
    assert.equal(segs[i].map((segment) => segment.text).join(""), row.text, `row ${i} (${row.type}) round-trips`);
  });
}

// Degradation: no language ⇒ no segments, same shape as the row list.
{
  const { rows } = createLiteDiff("a\nb", "a\nc", { maxLines: Infinity });
  assert.deepEqual(
    highlightDiffRows(rows, "a\nb", "a\nc", undefined),
    rows.map(() => undefined)
  );
  assert.deepEqual(highlightDiffRows([], "a", "a", "typescript"), []);
}
