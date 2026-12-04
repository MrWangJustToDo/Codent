/**
 * Syntax highlighting for LiteDiff, backed by the same lowlight engine that
 * powers `@git-diff-view` (so token classes stay consistent).
 *
 * Strategy (borrowed from gemini-cli's CodeColorizer, plus three improvements):
 *  - highlight whole hunk regions in one tokenizer pass, so multi-line constructs
 *    (template literals, block comments, JSX blocks) stay colored correctly — then
 *    split the AST back into per-line segments,
 *  - {@link highlightDiffRows} tokenizes each side of a diff region *separately*
 *    (`del` against the old file, `add` against the new one) and prefixes it with
 *    a bounded pre-roll of preceding same-side lines, so the tokenizer both knows
 *    the construct a hunk opens inside and never sees the other version's text,
 *  - FIFO-cache results by `lang\0text` so repeated renders are free,
 *  - unregistered languages fall back to plain text.
 */

import { highlighter } from "@git-diff-view/lowlight";

import type { LiteDiffRow } from "./lite-diff.js";
import type { DiffAST } from "@git-diff-view/lowlight";

/** Minimal hast node shapes (avoids a direct @types/hast dependency). */
interface HastRoot {
  type: "root";
  children: HastNode[];
}
interface HastText {
  type: "text";
  value: string;
}
interface HastElement {
  type: "element";
  properties?: { className?: string[] };
  children: Array<HastNode>;
}
type HastNode = HastText | HastElement | HastRoot | { type: string };

export interface LiteDiffSegment {
  text: string;
  /** highlight.js class names; resolved to theme colors at render time. */
  classes?: string[];
}

/** Max cached highlighted lines/regions. Explicit FIFO (push/shift) eviction. */
const MAX_HIGHLIGHT_CACHE_ENTRIES = 1024;
/** Skip highlighting for extremely long lines. */
const MAX_HIGHLIGHT_LINE_LENGTH = 500;
/** Skip region highlighting for extremely long regions (joined hunk text). */
const MAX_HIGHLIGHT_REGION_LENGTH = 4000;
/**
 * Same-side lines above a hunk that are fed to the tokenizer but never rendered.
 *
 * `createLiteDiff` keeps 1 line of context, so a region usually starts *inside* the
 * construct it belongs to (a block comment's body, a template literal, a JSX block)
 * and the tokenizer has no state for it. A pre-roll restoring a few preceding lines
 * is what makes those rows keep their `hljs-comment` class.
 */
const PREROLL_LINES = 60;
/** Char budget for the pre-roll, so a hunk under a huge literal block stays cheap. */
const PREROLL_CHARS = 8000;

const EXT_TO_LANG: Record<string, string> = {
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  json: "json",
  jsonc: "json",
  md: "markdown",
  markdown: "markdown",
  css: "css",
  scss: "scss",
  less: "less",
  html: "xml",
  xml: "xml",
  svg: "xml",
  vue: "vue",
  svelte: "xml",
  py: "python",
  rb: "ruby",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  cs: "csharp",
  php: "php",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  yml: "yaml",
  yaml: "yaml",
  toml: "ini",
  ini: "ini",
  sql: "sql",
  swift: "swift",
  lua: "lua",
  dart: "dart",
  graphql: "graphql",
  gql: "graphql",
  diff: "diff",
  patch: "diff",
};

const BASENAME_TO_LANG: Record<string, string> = {
  dockerfile: "dockerfile",
  makefile: "makefile",
  ".gitignore": "plaintext",
  ".env": "plaintext",
};

/** Map a file path to a registered highlight language, or undefined. */
export function langForPath(path: string): string | undefined {
  const base = path.split("/").pop() ?? path;
  const byBase = BASENAME_TO_LANG[base.toLowerCase()];
  if (byBase) return byBase;
  const ext = base.includes(".") ? base.split(".").pop()!.toLowerCase() : "";
  const lang = EXT_TO_LANG[ext];
  return lang && highlighter.hasRegisteredCurrentLang(lang) ? lang : undefined;
}

const cache = new Map<string, LiteDiffSegment[] | Array<LiteDiffSegment[] | undefined>>();
const cacheOrder: string[] = [];

function cacheResult(key: string, value: LiteDiffSegment[] | Array<LiteDiffSegment[] | undefined>): void {
  cache.set(key, value);
  cacheOrder.push(key);
  while (cacheOrder.length > MAX_HIGHLIGHT_CACHE_ENTRIES) {
    const oldest = cacheOrder.shift();
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function collectSegments(node: HastNode, inherited: string[], out: LiteDiffSegment[]): void {
  if (node.type === "text") {
    out.push({ text: (node as HastText).value, classes: inherited.length ? inherited : undefined });
    return;
  }
  if (node.type === "element") {
    const el = node as HastElement;
    const classes = [...inherited, ...(el.properties?.className ?? [])];
    for (const child of el.children) collectSegments(child, classes, out);
  }
  if (node.type === "root") {
    for (const child of (node as HastRoot).children) collectSegments(child, inherited, out);
  }
}

/**
 * Highlight a single line into colored segments. Returns undefined when the
 * language is unavailable or the line is too long to be worth it.
 */
export function highlightLine(text: string, lang: string | undefined): LiteDiffSegment[] | undefined {
  if (!lang || text.length > MAX_HIGHLIGHT_LINE_LENGTH) return undefined;

  const key = `${lang}\0${text}`;
  const cached = cache.get(key);
  if (cached) return cached as LiteDiffSegment[];

  const segments = highlightText(text, lang);
  if (!segments) return undefined;

  cacheResult(key, segments);
  return segments;
}

function highlightText(text: string, lang: string): LiteDiffSegment[] | undefined {
  try {
    const ast = highlighter.getAST(text, undefined, lang) as DiffAST | undefined;
    if (!ast) return undefined;
    const segments: LiteDiffSegment[] = [];
    collectSegments(ast, [], segments);
    return segments;
  } catch {
    return undefined;
  }
}

/**
 * Split a region AST into per-line segments. Each line is colored with the
 * context of the whole region, so multi-line tokens keep their class across
 * line breaks. Returns undefined when the AST does not cover the region text
 * exactly (alignment safety) — the caller degrades to per-line highlighting.
 */
function splitRegionSegments(joined: string, lang: string, lineCount: number): Array<LiteDiffSegment[]> | undefined {
  const flat = highlightText(joined, lang);
  if (!flat) return undefined;

  let total = 0;
  for (const seg of flat) total += seg.text.length;
  if (total !== joined.length) return undefined;

  const perLine: Array<LiteDiffSegment[]> = Array.from({ length: lineCount }, () => []);
  let line = 0;
  for (const seg of flat) {
    const parts = seg.text.split("\n");
    for (let p = 0; p < parts.length; p++) {
      if (p > 0) line++;
      if (line >= lineCount) break;
      if (parts[p]) perLine[line].push({ text: parts[p], classes: seg.classes });
    }
  }
  return perLine;
}

export interface HighlightLinesOptions {
  /**
   * Regions up to this many characters are tokenized in one pass; longer ones fall
   * back to per-line highlighting. {@link highlightDiffRows} raises it, because its
   * pre-roll makes a region inherently larger than a bare hunk.
   */
  maxChars?: number;
}

/**
 * Highlight a run of adjacent diff lines (a hunk region) in one pass, then
 * split the result back into per-line segments. Gives the tokenizer cross-line
 * context that per-line highlighting misses. Falls back to per-line
 * {@link highlightLine} when the language is missing, the region is too large,
 * or region splitting cannot be aligned safely.
 */
export function highlightLines(
  texts: string[],
  lang: string | undefined,
  options: HighlightLinesOptions = {}
): Array<LiteDiffSegment[] | undefined> {
  if (!lang || texts.length === 0) return texts.map(() => undefined);

  const maxChars = options.maxChars ?? MAX_HIGHLIGHT_REGION_LENGTH;
  const joined = texts.join("\n");
  const key = `${lang}\0r\0${maxChars}\0${joined}`;
  const cached = cache.get(key);
  if (cached) return cached as Array<LiteDiffSegment[] | undefined>;

  let perLine: Array<LiteDiffSegment[] | undefined>;
  if (texts.some((t) => t.includes("\n")) || joined.length > maxChars) {
    // Degraded input or huge region: no cross-line context.
    perLine = texts.map((t) => highlightLine(t, lang));
  } else {
    perLine = splitRegionSegments(joined, lang, texts.length) ?? texts.map((t) => highlightLine(t, lang));
  }

  cacheResult(key, perLine);
  return perLine;
}

/**
 * Highlight diff rows one side at a time: `del` rows are tokenized against the **old**
 * file, `add` rows against the **new** file, and `context` rows take the new side (the
 * post-edit truth, as every diff viewer does). Regions split at `gap` markers.
 *
 * Two rules are what make multi-line constructs readable:
 *  - never one pass over old+new text together. The row markers are stripped by
 *    `parsePatchRows`, so a `/*` opened on a removed line used to swallow the added
 *    lines that followed it — an added `const x = 2;` rendered as a comment.
 *  - each side's region is prefixed with a bounded pre-roll of that side's preceding
 *    file lines, so a construct opened above the hunk is still known to the tokenizer.
 *    The pre-roll segments are dropped; only the region's own rows are returned.
 *
 * The pre-roll keeps the cost proportional to the hunk rather than the file (a
 * 3800-line file costs the same as a 200-line one), which is why this does not
 * tokenize whole files the way the full `@git-diff-view` renderer does.
 */
export function highlightDiffRows(
  rows: LiteDiffRow[],
  oldFile: string,
  newFile: string,
  lang: string | undefined
): Array<LiteDiffSegment[] | undefined> {
  const perRow: Array<LiteDiffSegment[] | undefined> = new Array(rows.length).fill(undefined);
  if (!lang || rows.length === 0) return perRow;

  const oldLines = oldFile.split("\n");
  const newLines = newFile.split("\n");

  let start = 0;
  for (let i = 0; i <= rows.length; i++) {
    if (i === rows.length || rows[i].type === "gap") {
      if (i > start) {
        // Old side first, new side second: a context row belongs to both and the new
        // side (the line as it exists after the edit) wins.
        highlightSide(rows, start, i, oldLines, (row) => row.oldLine, "add", lang, perRow);
        highlightSide(rows, start, i, newLines, (row) => row.newLine, "del", lang, perRow);
      }
      start = i + 1;
    }
  }

  return perRow;
}

/** Tokenize one side of `rows[start, end)` (with pre-roll) and write the segments back. */
function highlightSide(
  rows: LiteDiffRow[],
  start: number,
  end: number,
  lines: string[],
  lineOf: (row: LiteDiffRow) => number | undefined,
  skip: LiteDiffRow["type"],
  lang: string,
  perRow: Array<LiteDiffSegment[] | undefined>
): void {
  const indexes: number[] = [];
  for (let i = start; i < end; i++) if (rows[i].type !== skip) indexes.push(i);
  if (indexes.length === 0) return;

  const texts = indexes.map((i) => rows[i].text);
  const regionChars = texts.reduce((total, text) => total + text.length + 1, 0);
  // A region already past the per-region budget cannot afford a pre-roll: let
  // `highlightLines` degrade it to per-line instead of tokenizing a huge slice.
  const pre = regionChars > MAX_HIGHLIGHT_REGION_LENGTH ? [] : preRoll(lines, lineOf(rows[indexes[0]]));
  const segs = highlightLines([...pre, ...texts], lang, {
    maxChars: PREROLL_CHARS + MAX_HIGHLIGHT_REGION_LENGTH,
  });

  for (let k = 0; k < indexes.length; k++) perRow[indexes[k]] = segs[pre.length + k];
}

/** The same side's lines immediately above `firstLine` (1-based), bounded by lines and chars. */
function preRoll(lines: string[], firstLine: number | undefined): string[] {
  if (!firstLine || firstLine <= 1) return [];
  const first = firstLine - 1; // 0-based index of the region's first line
  if (first > lines.length) return [];

  let start = Math.max(0, first - PREROLL_LINES);
  let chars = 0;
  for (let i = first - 1; i >= start; i--) {
    chars += lines[i].length + 1;
    if (chars > PREROLL_CHARS) {
      start = i + 1;
      break;
    }
  }
  return lines.slice(start, first);
}
