import { Box, Text } from "ink";

import { COMMAND_OUTPUT_MAX_VISIBLE, useCommandOutput } from "../hooks/use-command-output.js";
import { useSize } from "../hooks/use-size.js";
import { COLORS } from "../theme/colors.js";

import { ScrollableList } from "./ScrollableList.js";

import type { ReactNode } from "react";

/** Render each output record as one fixed two-column terminal row. */
const renderLine = (line: string, leftColumnWidth: number): ReactNode => {
  const dividerIndex = line.indexOf(" │ ");
  if (dividerIndex < 0) {
    return (
      <Box width="100%">
        <Text color={COLORS.muted} wrap="truncate-end">
          {line || " "}
        </Text>
      </Box>
    );
  }

  const left = line.slice(0, dividerIndex).trimEnd();
  const right = line.slice(dividerIndex + 3);

  return (
    <Box flexDirection="row" width="100%">
      <Box flexShrink={0} width={leftColumnWidth}>
        <Text color={COLORS.muted} wrap="truncate-end">
          {left}
        </Text>
      </Box>
      <Box flexShrink={0} paddingX={1}>
        <Text color={COLORS.muted}>│</Text>
      </Box>
      <Box flexGrow={1} flexShrink={1}>
        <Text color={COLORS.muted} wrap="truncate-end">
          {right || " "}
        </Text>
      </Box>
    </Box>
  );
};

export const CommandOutput = () => {
  const lines = useCommandOutput((s) => s.lines);
  const title = useCommandOutput((s) => s.title);
  const node = useCommandOutput((s) => s.node ?? null);
  const scrollOffset = useCommandOutput((s) => s.scrollOffset);
  const screenWidth = useSize((s) => s.state.screenWidth);

  if (!lines) return null;

  const leftColumnWidth = Math.max(12, Math.floor(((screenWidth || 80) - 4) * 0.42));
  const renderItem = (line: string) => renderLine(line, leftColumnWidth);

  return (
    <Box flexDirection="column" width="100%" paddingLeft={2}>
      {title && (
        <Text color={COLORS.primary} bold>
          {title}
        </Text>
      )}
      <ScrollableList
        items={lines as string[]}
        maxVisible={COMMAND_OUTPUT_MAX_VISIBLE}
        scrollOffset={scrollOffset}
        renderItem={renderItem}
      />
      {node}
    </Box>
  );
};
