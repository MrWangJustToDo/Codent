/**
 * Path-operand extraction driven by the declarative command specs.
 *
 * The spec owns which arguments are files (plain operands, pattern-first search tools, program-
 * first filters, find's leading starting points, git's directory options, or path-role option
 * values). This module is one generic walker over that metadata; it contains no command-name list.
 */

import { hasParsedOption, parseDenyInvocation, parseInvocation } from "./option-values.js";
import { getCommandSpec } from "./readonly-rules.js";

/** Whether a command's operands are inspected for workspace containment. */
export function isPathBearingCommand(name: string): boolean {
  return getCommandSpec(name)?.pathBearing === true;
}

const PATTERN_OPTION_NAMES: readonly string[] = ["-e", "--regexp", "-f", "--file"];

/**
 * Collect file operands for a command according to its spec. Returns `[]` for commands that have
 * no path axis (the analyzer only calls this for path-bearing specs).
 */
export function pathArgs(tokens: string[]): string[] {
  const name = tokens[0]?.toLowerCase() ?? "";
  const spec = getCommandSpec(name);
  if (!spec?.pathBearing) return [];

  if (spec.extractPaths) {
    const custom = spec.extractPaths(tokens);
    if (spec.options.mode === "allow-list") {
      const parsed = parseInvocation(tokens, spec.options.allowed, {
        dashDashEndsOptions: spec.dashDashEndsOptions !== false,
      });
      return Array.from(new Set([...custom, ...parsed.pathValues]));
    }
    return custom;
  }

  if (spec.options.mode === "allow-list") {
    const parsed = parseInvocation(tokens, spec.options.allowed, {
      dashDashEndsOptions: spec.dashDashEndsOptions !== false,
    });
    let operands = parsed.operands.map((operand) => operand.text);
    if (spec.programPositional && !hasParsedOption(parsed, spec.programOptions ?? [])) {
      operands = operands.slice(1);
    }
    if (
      spec.patternFirst &&
      !hasParsedOption(parsed, PATTERN_OPTION_NAMES) &&
      !hasParsedOption(parsed, spec.patternOptionalOptions ?? [])
    ) {
      operands = operands.slice(1);
    }
    return Array.from(new Set([...operands, ...parsed.pathValues]));
  }

  const parsed = parseDenyInvocation(tokens, spec.options.optionValues);
  let args = parsed.operands.map((operand) => operand.text);
  if (spec.skipPlusOperands) {
    args = args.filter((item) => !item.startsWith("+"));
  }
  if (
    spec.patternFirst &&
    !parsed.occurrences.some((option) => PATTERN_OPTION_NAMES.includes(option.canonical)) &&
    !parsed.occurrences.some((option) => (spec.patternOptionalOptions ?? []).includes(option.canonical))
  ) {
    args = args.slice(1);
  }
  return Array.from(new Set([...args, ...parsed.pathValues]));
}
