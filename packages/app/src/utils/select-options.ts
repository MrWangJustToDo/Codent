import type { SelectOption } from "../hooks/use-select.js";

/** Whether an option row can receive the selection cursor. */
export function isSelectableOption(option: SelectOption | undefined): option is SelectOption {
  return Boolean(option && option.kind !== "separator" && !option.disabled);
}

/** Find the next interactive row, wrapping and skipping separators/disabled rows. */
export function nextSelectableOptionIndex(options: readonly SelectOption[], start: number, direction: 1 | -1): number {
  if (options.length === 0) return 0;
  let index = ((start % options.length) + options.length) % options.length;
  for (let count = 0; count < options.length; count += 1) {
    if (isSelectableOption(options[index])) return index;
    index = (index + direction + options.length) % options.length;
  }
  return Math.max(0, Math.min(start, options.length - 1));
}

/** Resolve a remembered option value to a safe initial cursor index. */
export function optionIndexByValue(options: readonly SelectOption[], value: string): number {
  return Math.max(
    0,
    options.findIndex((option) => option.value === value)
  );
}
