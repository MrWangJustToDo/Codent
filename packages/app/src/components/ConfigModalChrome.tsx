import { Box, Text } from "ink";
import { createContext, useContext } from "react";

import { WelcomePanel, welcomeLayoutForWidth } from "../layout/WelcomePanel.js";
import { BG, COLORS } from "../theme/colors.js";

import { FullBox } from "./FullBox.js";

import type { ReactNode } from "react";

export interface ConfigModalLayout {
  paddingX: number;
  innerWidth: number;
  compactChrome: boolean;
}

/** Shared layout metrics for the config modal family (model + global editors). */
export function configModalLayout(screenWidth: number): ConfigModalLayout {
  const { paddingX, innerWidth } = welcomeLayoutForWidth(screenWidth);
  return {
    paddingX,
    innerWidth,
    // Chrome (title + hints) collapses at the same 80-column boundary as the full wordmark.
    compactChrome: screenWidth < 80,
  };
}

const ConfigModalLayoutContext = createContext<ConfigModalLayout>(configModalLayout(80));

/** Modal chrome metrics for nested Global editor screens rendered inside a shell. */
export function useConfigModalLayout(): ConfigModalLayout {
  return useContext(ConfigModalLayoutContext);
}

/** Shared full-screen config modal shell: brand mark, divider, page title and progress. */
export function ConfigModalShell({
  screenWidth,
  pageTitle,
  meta,
  subtitle,
  children,
}: {
  screenWidth: number;
  pageTitle: string;
  meta?: string;
  subtitle?: string;
  children: ReactNode;
}) {
  const layout = configModalLayout(screenWidth);
  return (
    <ConfigModalLayoutContext.Provider value={layout}>
      <FullBox flexDirection="column">
        <WelcomePanel variant="config" screenWidth={screenWidth} />
        <Box flexDirection="column" paddingX={layout.paddingX}>
          <Text color={BG.border}>{"─".repeat(layout.innerWidth)}</Text>
          <Box marginTop={1} justifyContent="space-between" width="100%" flexShrink={0}>
            <Box flexShrink={1}>
              <Text bold color={COLORS.primary} wrap="truncate">
                {pageTitle}
              </Text>
            </Box>
            {meta ? (
              <Text color={COLORS.muted} dimColor wrap="truncate">
                {meta}
              </Text>
            ) : null}
          </Box>
          {subtitle ? (
            <Text color={COLORS.muted} dimColor wrap="truncate">
              {subtitle}
            </Text>
          ) : null}
          {children}
        </Box>
      </FullBox>
    </ConfigModalLayoutContext.Provider>
  );
}

/** Shared step header: title on the left, keyboard hint on the right, optional description below. */
export function ConfigModalStepHeader({
  title,
  hint,
  description,
}: {
  title: string;
  hint?: string;
  description?: string;
}) {
  return (
    <Box flexDirection="column" width="100%" flexShrink={0}>
      <Box justifyContent="space-between" width="100%" flexShrink={0}>
        <Box flexShrink={1}>
          <Text color={COLORS.text} wrap="truncate">
            {title}
          </Text>
        </Box>
        {hint ? (
          <Text color={COLORS.muted} dimColor wrap="truncate">
            {hint}
          </Text>
        ) : null}
      </Box>
      {description ? (
        <Text color={COLORS.muted} dimColor wrap="truncate">
          {description}
        </Text>
      ) : null}
    </Box>
  );
}

/** Shared modal error row, matching ConfigEditor's bottom placement and danger styling. */
export function ConfigModalError({ message }: { message: string }) {
  if (!message) return null;
  return (
    <Box marginTop={1}>
      <Text color={COLORS.danger}>✖ {message}</Text>
    </Box>
  );
}
