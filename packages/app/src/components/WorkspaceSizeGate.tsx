import { Box, Text } from "ink";

import { useWorkspaceSize } from "../hooks/use-workspace-size.js";
import { COLORS } from "../theme/colors.js";

import type { ReactNode } from "react";

/**
 * The workspace panel's gate: children when the terminal can hold the split, a notice when it cannot.
 *
 * A wrapper rather than a branch at the call site, because the decision and the explanation have to
 * name the same numbers — the terminal's size *is* what the notice reports — and one component that
 * owns both cannot drift apart. Passing `children` through also keeps the panel one JSX tree instead
 * of a ternary wrapped around every row of it, and lets the split's geometry stay uncomputed when
 * there is nothing to draw.
 *
 * `Esc` still closes the panel: the input hook is mounted above this gate, not inside it.
 */
export const WorkspaceSizeGate = ({ children }: { children: ReactNode }) => {
  const { screenWidth, screenHeight, minWidth, minHeight, tooSmall } = useWorkspaceSize();
  if (!tooSmall) return <>{children}</>;
  return (
    <Box flexDirection="column" width={screenWidth} height={screenHeight} alignItems="center" justifyContent="center">
      <Text color={COLORS.warning}>Workspace unavailable</Text>
      <Text color={COLORS.muted} dimColor>
        the terminal is too small — needs {minWidth}×{minHeight}, has {screenWidth}×{screenHeight}
      </Text>
      <Text color={COLORS.muted} dimColor>
        resize the window, or press Esc to close
      </Text>
    </Box>
  );
};
