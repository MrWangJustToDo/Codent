import { Box, Text } from "ink";
import { StreamMarkdown } from "ink-stream-markdown";
import { memo } from "react";

import { useStaticContext } from "../context/static-context.js";
import { useSize } from "../hooks";
import { useTheme } from "../hooks/use-theme.js";
import { COLORS } from "../theme/colors.js";
import { markdownTheme } from "../theme/markdown-theme.js";

import { MarkdownBlocks } from "./MarkdownBlocks.js";

import type { TextPart } from "@tanstack/ai";

export interface TextPartViewProps {
  part: TextPart;
  role: string;
}

/**
 * Streaming parse options for live text parts.
 *
 * Enables ink-stream-markdown's incremental stream parse: one `md` instance is reused across
 * re-renders, and `streamParse: "auto"` (plus stable top-level node reuse) makes the underlying
 * parser cache safe-markdown transforms, line offsets and previously parsed stable nodes while
 * only re-parsing the appended tail.
 *
 * Both live paths use it — `MarkdownBlocks` hands it to the parser directly, and the single-Text
 * fallback hands it to `StreamMarkdown`. Static views (plan preview, compaction summary)
 * intentionally keep the one-shot parse.
 */
const STREAMING_PARSE_OPTIONS = { streamParse: "auto", reuseStableTopLevelNodes: true } as const;

/** Render a text part for assistant messages (user messages are handled by UserMessageView) */
export const TextPartView = memo(({ part }: TextPartViewProps) => {
  const width = useSize((s) => s.state.screenWidth);
  const themeName = useTheme((s) => s.theme);

  const { staticMessage } = useStaticContext();

  /**
   * Columns the markdown gets: 2 for the row's own padding, 2 for the `"✦ "` prefix and 2 for the
   * transcript gutter — the budget the single-Text path already renders against.
   */
  const contentWidth = width - 6;

  // Built per render, like the other markdown views: `markdownTheme` is MUTATED in place by
  // `rebuildMarkdownTheme()`, so there is nothing stable to memoize on — the palette switch
  // re-renders (and `MessageView` remounts, keyed by the palette name) instead.
  const theme = { ...markdownTheme, width: contentWidth };

  const content = part.content.trimEnd();

  /**
   * Live rows freeze their completed blocks (`MarkdownBlocks`); finished rows do not.
   *
   * A row promoted into `MessageList`'s static region is ALREADY a `<StaticRender>` leaf — its
   * content only re-renders when the row's `deps` move — so nesting block leaves inside it would
   * pay for a cache the outer leaf already provides. The width gate is the other half: a leaf
   * cached at width 0 is laid out at zero columns and reports a nonsense height (see
   * `MessageList`'s `widthReady`), so before the first real measurement both paths stay on the
   * single-Text render.
   */
  const freezeBlocks = !staticMessage && contentWidth > 0;

  return (
    <Box flexDirection="row">
      <Box flexShrink={0}>
        <Text color={COLORS.accent}>{"✦ "}</Text>
      </Box>
      {freezeBlocks ? (
        <MarkdownBlocks
          content={content}
          width={contentWidth}
          theme={theme}
          themeKey={themeName}
          parseOptions={STREAMING_PARSE_OPTIONS}
        />
      ) : (
        // `streaming` is REQUIRED here, not decorative. 0.0.11 resolves the parse mode as
        // `parseOptions?.final ?? !streaming` with `streaming` defaulting to FALSE, so a live text
        // part that passes only `parseOptions` gets `final: true` and re-parses the whole message
        // on every chunk — the streaming cache never engages. Up to 0.0.10 the resolver was "use
        // `parseOptions` as-is once it mentions `final` OR `streamParse`", which
        // `STREAMING_PARSE_OPTIONS` satisfied.
        //
        // It is passed as a conditional, not a constant: a row promoted into `MessageList`'s static
        // region is finished content, and re-parsing it incrementally there would only pay the
        // streaming bookkeeping for text that can no longer change. `StaticContext` is what tells
        // the two apart — see `MessageList`'s `staticMessage` wrappers. No `height` is set, so the
        // tail-anchored window that `streaming` also drives is inert.
        <StreamMarkdown theme={theme} parseOptions={STREAMING_PARSE_OPTIONS} streaming={!staticMessage}>
          {content}
        </StreamMarkdown>
      )}
    </Box>
  );
});

TextPartView.displayName = "TextPartView";
