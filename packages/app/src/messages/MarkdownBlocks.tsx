/**
 * Block-level freezing for a streaming markdown text part.
 *
 * `StreamMarkdown` re-renders the WHOLE document on every chunk: one `<Text>` holding every
 * rendered line, so the per-frame cost is O(document) even though only the tail changed. The
 * library amortizes the *string* work (`renderNodesToStringCached` keys each top-level block by
 * its content), but Ink still lays out, measures and re-emits every line of that single Text.
 *
 * This component splits the same document along its top-level node boundaries:
 *
 *   - every COMPLETED block becomes a `<StaticRender>` leaf, cached as a flat region in the Yoga
 *     tree, so it is rendered once and then neither laid out nor re-emitted while its content
 *     stays put;
 *   - only the LAST node stays live, because that is the only block a stream can still rewrite
 *     (a paragraph continuing, a list growing, a fence closing).
 *
 * The equivalence is not obvious and is asserted, not assumed: `renderNodesToString` joins
 * top-level blocks with `"\n\n"`, so each leaf boundary has to spend exactly one blank row — this
 * is the same construction `packages/myreact-terminal/bench/spacing-check.mjs` in the renderer
 * repo verifies against a single-Text render, block for block.
 *
 * Measured on that repo's `freeze-bench` (41.9KB document, 400B chunks, unthrottled): p50 frame
 * 18.0ms → 5.5ms with identical screen output. Small documents gain little (the tail dominates),
 * which is why this is applied to the live transcript and not to the one-shot views.
 */

import { Box, StaticRender, Text } from "ink";
import { createParser, ensureLanguage, renderNodesToString } from "ink-stream-markdown";
import { Fragment, useEffect, useMemo, useReducer } from "react";

import type { ParseOptions, ParsedNode, ThemeOptions } from "ink-stream-markdown";

// ============================================================================
// Constants
// ============================================================================

/**
 * A tall block inside a taller-than-screen transcript must keep its rows, not be shrunk to fit —
 * the same reason the renderer's scroll containers need `flexShrink: 0` on their children.
 */
const FROZEN_STYLE = { flexShrink: 0 } as const;

// ============================================================================
// Node content keys
// ============================================================================

/**
 * Content key per top-level node, memoized by node OBJECT.
 *
 * `deps` cannot be the node itself. Unchanged blocks are handed back by identity only while the
 * parser's `reuseStableTopLevelNodes` fast path is live, and that path needs an uninterrupted
 * stream on one parser instance — two live text parts (a transcript row and a summary stream, or
 * a subagent preview) interleave on the shared `getMarkdown()` instance, which drops the reuse
 * state and returns fresh objects for identical content. Identity would then read as "everything
 * changed" every frame (correct, but no caching at all), so the key is the content itself.
 *
 * The WeakMap keeps the cost proportional to what actually changed: a node reused by identity is
 * stringified once for its lifetime. When reuse does not engage, this degrades to one
 * `JSON.stringify` per block per frame — the same work `ink-stream-markdown`'s own block cache
 * already does on every chunk today, and far cheaper than re-rendering each block.
 */
const nodeKeys = new WeakMap<ParsedNode, string>();

const contentKeyOf = (node: ParsedNode): string => {
  const cached = nodeKeys.get(node);
  if (cached !== undefined) return cached;

  const key = JSON.stringify(node);
  nodeKeys.set(node, key);
  return key;
};

// ============================================================================
// Code-fence languages
// ============================================================================

/** Language tags of every code block, including nested ones (`StreamMarkdown`'s own walk). */
const collectCodeLanguages = (nodes: readonly ParsedNode[]): string[] => {
  const languages = new Set<string>();

  const walk = (list: readonly ParsedNode[]) => {
    for (const node of list) {
      const candidate = node as { type?: string; language?: string; children?: readonly ParsedNode[] };
      if (candidate.type === "code_block" && candidate.language) languages.add(candidate.language);
      if (Array.isArray(candidate.children)) walk(candidate.children);
    }
  };

  walk(nodes);
  return [...languages];
};

// ============================================================================
// Component
// ============================================================================

export interface MarkdownBlocksProps {
  /** The streaming markdown source (already trimmed by the caller). */
  content: string;
  /** Columns available to the markdown. Must equal `theme.width`, or lines get re-wrapped. */
  width: number;
  /**
   * Resolved theme, including `width`.
   *
   * Its IDENTITY is deliberately not part of a leaf's `deps`: the palette reaches a frozen block
   * through `themeKey` (a palette switch also remounts the row, via `MessageView`'s theme key),
   * so a rebuild cannot leave a block rendered in the previous palette.
   */
  theme: ThemeOptions;
  /** Theme identity (the palette name). A frozen block re-renders when it changes. */
  themeKey: string;
  /** Incremental stream parse options — the same object the single-Text path passes. */
  parseOptions?: ParseOptions;
}

/**
 * Renders a streaming markdown document as frozen completed blocks + one live tail.
 *
 * Only for LIVE rows: a row already promoted into `MessageList`'s static region is a
 * `<StaticRender>` leaf itself, and nesting another one there would pay for a cache the outer
 * leaf already provides.
 *
 * Deliberately not `memo`: its `theme` prop is rebuilt per render (`markdownTheme` is mutated in
 * place, so there is nothing stable to memoize on), which means the wrapper could never bail out —
 * a cache that never engages reads as a cache that works.
 */
export function MarkdownBlocks({ content, width, theme, themeKey, parseOptions }: MarkdownBlocksProps) {
  const parser = useMemo(() => createParser(), []);
  const nodes = useMemo(() => parser.parse(content, parseOptions), [parser, content, parseOptions]);

  // Grammars load asynchronously and a frozen block keeps the styling it was rendered with, so a
  // fence that lands before its grammar has to be re-rendered once the grammar arrives.
  // `StreamMarkdown` does this with its own `highlightVersion`; the block leaves bypass it, so the
  // same contract has to live here or a late language shows up unstyled forever.
  const [highlightVersion, bumpHighlight] = useReducer((count: number) => count + 1, 0);
  const languageKey = useMemo(() => collectCodeLanguages(nodes).join("\u0000"), [nodes]);
  const languages = useMemo(() => (languageKey ? languageKey.split("\u0000") : []), [languageKey]);

  useEffect(() => {
    if (languages.length === 0) return;

    let cancelled = false;
    Promise.all(languages.map((language) => ensureLanguage(language)))
      .then((loaded) => {
        if (!cancelled && loaded.some(Boolean)) bumpHighlight();
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [languages]);

  const blocks = nodes.map((node) => ({ key: contentKeyOf(node), node }));

  if (blocks.length === 0) return null;

  // Everything except the last node is final: a stream only ever appends to (or closes) the node
  // it is currently inside.
  const tail = blocks[blocks.length - 1];

  return (
    <Box flexDirection="column" width={width}>
      {blocks.slice(0, -1).map((block, index) => (
        <Fragment key={index}>
          <StaticRender width={width} deps={[width, themeKey, highlightVersion, block.key]} style={FROZEN_STYLE}>
            {() => <Text>{renderNodesToString([block.node], theme)}</Text>}
          </StaticRender>
          {/* The one blank row `renderNodesToString` would have spent on its "\n\n" join. */}
          <Box height={1} flexShrink={0} />
        </Fragment>
      ))}
      <Text>{renderNodesToString([tail.node], theme)}</Text>
    </Box>
  );
}
