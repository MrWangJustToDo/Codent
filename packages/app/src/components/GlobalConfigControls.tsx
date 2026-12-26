import { Box } from "ink";
import { createContext, useContext } from "react";

import { useMainInput } from "../hooks/input";
import { useSelectPicker } from "../hooks/use-select-picker.js";
import { listNavHint } from "../utils/keyboard-labels.js";

import { ConfigModalStepHeader, useConfigModalLayout } from "./ConfigModalChrome.js";
import { SelectListView } from "./SelectList.js";

import type { SelectOption } from "../hooks/use-select.js";
import type { ReactNode } from "react";

export const GlobalConfigActive = createContext(true);

export function GlobalConfigStep({
  title,
  description,
  hint,
  children,
}: {
  title: string;
  description?: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <Box flexDirection="column">
      <ConfigModalStepHeader title={title} description={description} hint={hint} />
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
  const { compactChrome } = useConfigModalLayout();
  const content = <SelectListView options={options} selectedIndex={picker.selectedIndex} />;
  return title ? (
    <GlobalConfigStep
      title={title}
      description={description}
      hint={listNavHint("accept", `back to ${backLabel}`, compactChrome)}
    >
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
