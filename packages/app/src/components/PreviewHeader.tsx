import { Box, Text } from "ink";

import { COLORS } from "../theme/colors.js";

/**
 * One-row header above a preview pane's content: the file name, then a dim summary.
 *
 * Both runs are nested inside ONE `<Text>`, deliberately. Nested Texts are inline runs, not flex
 * items, so the row has a single item for the renderer to truncate; as two SIBLING Texts each one
 * shrinks on its own, and the default `wrap` does not shorten the long one — it continues it on a
 * second row. Measured on a 40-column pane with a 70-character name: three rows (the name split in
 * two, the summary below it) against one. The header then pushed the code view down and the pane's
 * `overflow="hidden"` swallowed the last content row. A file name wider than the pane now ends in
 * `…` (`truncate-end`), which also tells the reader the name is cut rather than genuinely that
 * long. The detail is what gives way: a name that fills the bar leaves no room for it.
 *
 * See `WorkspaceModeHeader` for the same one-`<Text>` rule on the panel's top bar. Like that bar,
 * this header owns exactly ONE row — which is what the preview's height budget (`height - 1`) and
 * the image view's row budget already assume.
 */
export const PreviewHeader = ({ title, detail }: { title: string; detail: string }) => (
  <Box flexShrink={0}>
    <Text wrap="truncate-middle">
      <Text bold color={COLORS.primary}>
        {title}
      </Text>
      <Text color={COLORS.muted} dimColor>
        {" "}
        — {detail}
      </Text>
    </Text>
  </Box>
);
