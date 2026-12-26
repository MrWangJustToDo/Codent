import { useState } from "react";

import { isSelectableOption, nextSelectableOptionIndex } from "../utils/select-options.js";

import type { SelectOption } from "./use-select.js";
import type { Key } from "ink";

interface SelectPickerOptions {
  options: readonly SelectOption[];
  initialIndex?: number;
  onSelect: (option: SelectOption, index: number) => void;
  onCancel: () => void;
}

/** Local selection state and key handling only. The owning screen chooses the input scope and activation. */
export function useSelectPicker({ options, initialIndex = 0, onSelect, onCancel }: SelectPickerOptions) {
  const [cursorIndex, setCursorIndex] = useState(initialIndex);
  const clampCursor = (index: number) => Math.max(0, Math.min(index, options.length - 1));
  const selectedIndex = nextSelectableOptionIndex(options, clampCursor(cursorIndex), 1);

  function move(direction: 1 | -1): void {
    setCursorIndex((index) => {
      const current = nextSelectableOptionIndex(options, clampCursor(index), 1);
      return nextSelectableOptionIndex(options, current + direction, direction);
    });
  }

  function handleInput(_input: string, key: Key): void {
    if (key.escape) {
      onCancel();
    } else if (options.length > 0) {
      if (key.upArrow) {
        move(-1);
      } else if (key.downArrow) {
        move(1);
      } else if (key.return) {
        const option = options[selectedIndex];
        if (isSelectableOption(option)) onSelect(option, selectedIndex);
      }
    }
  }

  return { selectedIndex, handleInput, reset: setCursorIndex };
}
