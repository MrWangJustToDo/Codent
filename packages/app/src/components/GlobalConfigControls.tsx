import { Box, Text } from "ink";
import { createContext, useContext } from "react";

import { useMainInput } from "../hooks/input";
import { useSelectPicker } from "../hooks/use-select-picker.js";

import { SelectListView } from "./SelectList.js";

import type { SelectOption } from "../hooks/use-select.js";
import type { ReactNode } from "react";

export const GlobalConfigActive = createContext(true);

/** Shared picker surface; mounting a new step resets its cursor and isolates keyboard ownership. */
export function GlobalConfigChoice({
  options,
  onSelect,
  onBack,
}: {
  options: readonly SelectOption[];
  onSelect: (value: string) => void;
  onBack: () => void;
}) {
  const picker = useSelectPicker({ options, onSelect: (option) => onSelect(option.value), onCancel: onBack });
  useMainInput(picker.handleInput, { when: useContext(GlobalConfigActive) });
  return (
    <Box flexDirection="column">
      <SelectListView options={options} selectedIndex={picker.selectedIndex} />
      <Text dimColor>↑↓ choose · Enter accept · Esc back</Text>
    </Box>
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
