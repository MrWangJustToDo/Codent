import { useState } from "react";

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
  const selectedIndex = Math.max(0, Math.min(cursorIndex, options.length - 1));

  function handleInput(_input: string, key: Key): void {
    if (key.escape) {
      onCancel();
    } else if (options.length > 0) {
      if (key.upArrow) {
        setCursorIndex((i) => (Math.min(Math.max(i, 0), options.length - 1) - 1 + options.length) % options.length);
      } else if (key.downArrow) {
        setCursorIndex((i) => (Math.min(Math.max(i, 0), options.length - 1) + 1) % options.length);
      } else if (key.return) {
        const option = options[selectedIndex];
        if (option) onSelect(option, selectedIndex);
      }
    }
  }

  return { selectedIndex, handleInput, reset: setCursorIndex };
}
