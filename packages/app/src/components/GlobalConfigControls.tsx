import { Box, Text } from "ink";
import { createContext, useContext } from "react";

import { useMainInput } from "../hooks/input";
import { useSelectPicker } from "../hooks/use-select-picker.js";
import { BG, COLORS } from "../theme/colors.js";

import { SelectListView } from "./SelectList.js";

import type { SelectOption } from "../hooks/use-select.js";
import type { ReactNode } from "react";

export const GlobalConfigActive = createContext(true);

function Divider() {
  return (
    <Box
      width="100%"
      borderStyle="single"
      borderTop
      borderBottom={false}
      borderLeft={false}
      borderRight={false}
      borderTopColor={BG.border}
      borderTopDimColor
    />
  );
}

export function GlobalConfigHeader({ title, subtitle }: { title: string; subtitle?: string }) {
  return (
    <Box flexDirection="column">
      <Box>
        <Text bold color={COLORS.primary} wrap="truncate">
          {title}
        </Text>
      </Box>
      {subtitle ? (
        <Text color={COLORS.muted} dimColor wrap="truncate">
          {subtitle}
        </Text>
      ) : null}
      <Divider />
    </Box>
  );
}

export function GlobalConfigStep({
  title,
  description,
  children,
}: {
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <Box flexDirection="column" marginTop={1}>
      <Text bold color={COLORS.text} wrap="truncate">
        {title}
      </Text>
      {description ? (
        <Text color={COLORS.muted} dimColor wrap="truncate">
          {description}
        </Text>
      ) : null}
      <Box flexDirection="column" marginTop={1}>
        {children}
      </Box>
    </Box>
  );
}

/** Shared picker surface; mounting a new step resets its cursor and isolates keyboard ownership. */
export function GlobalConfigChoice({
  options,
  onSelect,
  onBack,
  title,
  description,
  backLabel = "the previous step",
  initialIndex,
}: {
  options: readonly SelectOption[];
  onSelect: (value: string) => void;
  onBack: () => void;
  title?: string;
  description?: string;
  backLabel?: string;
  initialIndex?: number;
}) {
  const picker = useSelectPicker({
    options,
    initialIndex,
    onSelect: (option) => onSelect(option.value),
    onCancel: onBack,
  });
  useMainInput(picker.handleInput, { when: useContext(GlobalConfigActive) });
  const content = (
    <>
      <SelectListView options={options} selectedIndex={picker.selectedIndex} />
      <Text dimColor wrap="truncate">
        ↑↓ choose · Enter accept · Esc back to {backLabel}
      </Text>
    </>
  );
  return title ? (
    <GlobalConfigStep title={title} description={description}>
      {content}
    </GlobalConfigStep>
  ) : (
    <Box flexDirection="column">{content}</Box>
  );
}

/** Keep a section draft mounted while making its hidden input handlers inactive. */
export function GlobalConfigPanel({ active, children }: { active: boolean; children: ReactNode }) {
  return (
    <GlobalConfigActive.Provider value={active}>
      <Box flexDirection="column" display={active ? "flex" : "none"}>
        {children}
      </Box>
    </GlobalConfigActive.Provider>
  );
}
