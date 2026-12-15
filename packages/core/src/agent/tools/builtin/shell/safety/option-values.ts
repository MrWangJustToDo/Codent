/**
 * Generic option-value parsing + program checks for shell command safety.
 *
 * The declarative command specs (`readonly-rules.ts`) own *what* each command allows; this module
 * owns the one parser that walks an argv according to that spec. Keeping the parser generic means
 * adding a command no longer adds a bespoke token loop — a spec declares option arity/roles and
 * the same parser extracts values, unknown options, and path operands for every command.
 *
 * Two policies share the parser:
 *
 * - **allow-list** specs: every option must be declared; unknown options make the invocation
 *   non-read-only (fail-closed), and declared write/exec options deny read-only status.
 * - **deny-list** specs (simple read-only commands whose option space is known to be non-mutating):
 *   `optionValues` declares value arity, which values name files (path-role), and write/exec
 *   effects (module/config loading options such as eslint `--config`/`--parser`/`--plugin`); the
 *   sequential parser skips consumed values from operands while the spec's predicate checks
 *   mutating flags. GNU getopt unique long-option prefixes are resolved against the same table;
 *   ambiguous prefixes fail closed, and `rejectUnknownOptions` rejects any undeclared option.
 */

export type OptionEffect = "read" | "write" | "exec";
export type OptionValueRole = "value" | "path";

export interface OptionSpec {
  /** Number of values consumed by a bare option occurrence (default 0). */
  arity?: 0 | 1 | 2;
  /** `write`/`exec` options deny read-only status if present. */
  effect?: OptionEffect;
  /** Semantic role of each consumed value (default all `"value"`). */
  valueRoles?: readonly OptionValueRole[];
}

export interface ParsedOption {
  name: string;
  values: string[];
  effect: OptionEffect;
}

export interface ParsedOperand {
  text: string;
  index: number;
}

export interface ParsedInvocation {
  options: ParsedOption[];
  operands: ParsedOperand[];
  /** Raw values whose option role was `path`. */
  pathValues: string[];
  unknownOptions: string[];
}

/** Per-option value spec for deny-list commands: arity, path values and execution/mutation effect. */
export interface DenyOptionSpec {
  arity: number;
  /** 0-based positions among the consumed values that are file paths. */
  pathValues?: readonly number[];
  /** `write`/`exec` options deny read-only status if present (`read` default). */
  effect?: OptionEffect;
}

/** Legacy deny-list value map shape (arity only) plus the path-aware shape. */
export type DenyOptionValue = number | DenyOptionSpec;

export interface ParsedDenyOption {
  /** Exact spelling found (`-s`, `--set`, ...), without any attached value. */
  canonical: string;
  values: string[];
}

export interface ParsedDenyInvocation {
  occurrences: ParsedDenyOption[];
  /** Option values whose role is a file path. */
  pathValues: string[];
  operands: ParsedOperand[];
  /** Long options whose abbreviation matches more than one known option (fail-closed). */
  ambiguousOptions: string[];
}

function rolesFor(spec: OptionSpec, count: number): OptionValueRole[] {
  const declared = spec.valueRoles ?? [];
  return Array.from({ length: count }, (_, index) => declared[index] ?? "value");
}

function recordValues(parsed: ParsedInvocation, spec: OptionSpec, values: string[]): void {
  const roles = rolesFor(spec, values.length);
  for (let i = 0; i < values.length; i += 1) {
    if (roles[i] === "path") parsed.pathValues.push(values[i]!);
  }
}

/**
 * Parse `tokens` against an allow-list of options. Unknown options are recorded and do not throw;
 * the caller marks the invocation non-read-only. Values are consumed according to `arity`, with
 * attached forms supported (`--key=value`, short `-kvalue` / clusters `-rn`).
 */
export function parseInvocation(
  tokens: readonly string[],
  allowed: Readonly<Record<string, OptionSpec>>,
  options: { dashDashEndsOptions?: boolean } = {}
): ParsedInvocation {
  const parsed: ParsedInvocation = {
    options: [],
    operands: [],
    pathValues: [],
    unknownOptions: [],
  };
  let optionsEnded = false;
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (i === 0) {
      // Command name.
      i += 1;
      continue;
    }
    if (optionsEnded) {
      parsed.operands.push({ text: token, index: i });
      i += 1;
      continue;
    }
    if (token === "--") {
      // Find keeps parsing predicates after `--` (it only terminates find's own options/starting
      // point list); every other command treats `--` as end-of-options.
      if (options.dashDashEndsOptions !== false) optionsEnded = true;
      i += 1;
      continue;
    }
    if (token.startsWith("--") && token.length > 2) {
      const eq = token.indexOf("=");
      const name = eq >= 0 ? token.slice(0, eq) : token;
      const spec = allowed[name];
      if (!spec) {
        parsed.unknownOptions.push(token);
        i += 1;
        continue;
      }
      const values: string[] = [];
      const arity = spec.arity ?? 0;
      let missingValue = false;
      if (eq >= 0) {
        // `--opt=value`: the attached word is the first value. An arity>1 option still consumes
        // its remaining values from following tokens (and records them as option values), so an
        // arity-2 option cannot lose its second value/role or turn it into an operand.
        values.push(token.slice(eq + 1));
        i += 1;
        for (let k = 1; k < arity; k += 1) {
          const next = tokens[i];
          if (next === undefined || (next.startsWith("-") && next.length > 1)) {
            // An attached value cannot satisfy the remaining required slots when the next word
            // looks like another option (`--slurpfile=name --from-file FILE`). Fail closed rather
            // than swallowing that option as a value and misassigning roles/paths.
            missingValue = true;
            break;
          }
          values.push(next);
          i += 1;
        }
      } else {
        i += 1;
        for (let k = 0; k < arity; k += 1) {
          if (i < tokens.length) {
            values.push(tokens[i]!);
            i += 1;
          } else {
            missingValue = true;
          }
        }
      }
      if (missingValue) {
        // Fail closed: an option whose required value is absent cannot be proven safe.
        parsed.unknownOptions.push(token);
      }
      if (!missingValue || values.length > 0) recordValues(parsed, spec, values);
      parsed.options.push({ name, values, effect: spec.effect ?? "read" });
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      // Single-dash multi-letter option (find's `-name`, `-maxdepth`, …): match the WHOLE token
      // before falling back to short-flag cluster parsing. Without this, `-name` was read as
      // `-n` + `-a` + … and rejected as an unknown option.
      const wholeSpec = allowed[token];
      if (wholeSpec) {
        const values: string[] = [];
        const arity = wholeSpec.arity ?? 0;
        i += 1;
        for (let k = 0; k < arity; k += 1) {
          const next = tokens[i];
          if (next === undefined) break;
          values.push(next);
          i += 1;
        }
        recordValues(parsed, wholeSpec, values);
        parsed.options.push({ name: token, values, effect: wholeSpec.effect ?? "read" });
        continue;
      }
      let pos = 1;
      let failed = false;
      const optionsForToken: ParsedOption[] = [];
      while (pos < token.length) {
        const name = `-${token[pos]!}`;
        const spec = allowed[name];
        if (!spec) {
          parsed.unknownOptions.push(token);
          failed = true;
          break;
        }
        const arity = spec.arity ?? 0;
        if (arity === 0) {
          optionsForToken.push({ name, values: [], effect: spec.effect ?? "read" });
          pos += 1;
          continue;
        }
        const values: string[] = [];
        const attached = token.slice(pos + 1);
        if (attached.length > 0) {
          values.push(attached);
          pos = token.length;
          // Extra arity slots come from following tokens when a short option needs more than one
          // value and the attached rest only covers the first.
          for (let k = 1; k < arity; k += 1) {
            const next = tokens[i + 1];
            if (next === undefined) break;
            i += 1;
            values.push(next);
          }
        } else {
          pos = token.length;
          for (let k = 0; k < arity; k += 1) {
            const next = tokens[i + 1];
            if (next === undefined) break;
            i += 1;
            values.push(next);
          }
        }
        recordValues(parsed, spec, values);
        optionsForToken.push({ name, values, effect: spec.effect ?? "read" });
      }
      if (!failed) {
        for (const option of optionsForToken) parsed.options.push(option);
      }
      i += 1;
      continue;
    }
    parsed.operands.push({ text: token, index: i });
    i += 1;
  }
  return parsed;
}

function normalizeDenySpec(value: DenyOptionValue | undefined): DenyOptionSpec | undefined {
  if (value === undefined) return undefined;
  return typeof value === "number" ? { arity: value } : value;
}

function recordDenyPathValues(parsed: ParsedDenyInvocation, spec: DenyOptionSpec, values: string[]): void {
  const pathPositions = new Set(spec.pathValues ?? []);
  for (let index = 0; index < values.length; index += 1) {
    if (pathPositions.has(index)) parsed.pathValues.push(values[index]!);
  }
}

/**
 * Sequentially parse an argv for a deny-list spec's value map.
 *
 * The old implementation iterated every token independently, so a value consumed by the previous
 * option was itself read as an option and its own value was skipped: `diff -x --label /etc/passwd`
 * consumed both `--label` and `/etc/passwd` as option values and dropped the path operand. This
 * walks left to right, advancing past consumed values, and handles `--opt=value` plus short
 * attached/clustered spellings (`-X/etc/passwd`, `-us@0`). Values whose role is `path` are
 * returned separately for containment checking.
 */
export function parseDenyInvocation(
  tokens: readonly string[],
  counts: Readonly<Record<string, DenyOptionValue>> | undefined
): ParsedDenyInvocation {
  const parsed: ParsedDenyInvocation = {
    occurrences: [],
    pathValues: [],
    operands: [],
    ambiguousOptions: [],
  };
  if (!counts) {
    let optionsEnded = false;
    for (let i = 1; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (!optionsEnded && token === "--") {
        optionsEnded = true;
        continue;
      }
      if (!optionsEnded && token.startsWith("-") && token.length > 1) continue;
      parsed.operands.push({ text: token, index: i });
    }
    return parsed;
  }

  let optionsEnded = false;
  let i = 1;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (optionsEnded) {
      parsed.operands.push({ text: token, index: i });
      i += 1;
      continue;
    }
    if (token === "--") {
      optionsEnded = true;
      i += 1;
      continue;
    }
    if (token.startsWith("--") && token.length > 2) {
      const eq = token.indexOf("=");
      const rawName = eq >= 0 ? token.slice(0, eq) : token;
      let name = rawName;
      let spec = normalizeDenySpec(counts[name]);
      if (!spec) {
        // GNU getopt_long accepts any unambiguous prefix of a long option (`--se` = `--set`,
        // `--ref` = `--reference`). Resolve it against the known table so its mutating effect and
        // path roles apply to the abbreviation too; an ambiguous prefix fails closed.
        const matches = Object.keys(counts).filter(
          (key) => key.startsWith("--") && key.length > rawName.length && key.startsWith(rawName)
        );
        if (matches.length === 1) {
          name = matches[0]!;
          spec = normalizeDenySpec(counts[name]);
        } else if (matches.length > 1) {
          parsed.ambiguousOptions.push(rawName);
          parsed.occurrences.push({
            canonical: rawName,
            values: eq >= 0 ? [token.slice(eq + 1)] : [],
          });
          i += 1;
          continue;
        }
      }
      if (!spec) {
        parsed.occurrences.push({ canonical: rawName, values: eq >= 0 ? [token.slice(eq + 1)] : [] });
        i += 1;
        continue;
      }
      const values: string[] = [];
      let remaining = spec.arity;
      if (eq >= 0) {
        values.push(token.slice(eq + 1));
        remaining -= 1;
        i += 1;
      } else {
        i += 1;
      }
      for (let k = 0; k < remaining; k += 1) {
        if (i >= tokens.length) break;
        values.push(tokens[i]!);
        i += 1;
      }
      recordDenyPathValues(parsed, spec, values);
      parsed.occurrences.push({ canonical: name, values });
      continue;
    }
    if (token.startsWith("-") && token.length > 1 && token !== "-") {
      let pos = 1;
      while (pos < token.length) {
        const chars = token.slice(pos);
        // A whole single-dash option (`-name`, `-maxdepth`) matches first.
        const whole = counts[chars];
        if (whole !== undefined) {
          const spec = normalizeDenySpec(whole)!;
          const values: string[] = [];
          i += 1;
          for (let k = 0; k < spec.arity; k += 1) {
            if (i >= tokens.length) break;
            values.push(tokens[i]!);
            i += 1;
          }
          recordDenyPathValues(parsed, spec, values);
          parsed.occurrences.push({ canonical: chars, values });
          pos = token.length;
          i -= 1; // the outer increment advances past this token
          break;
        }
        const name = `-${token[pos]!}`;
        const spec = normalizeDenySpec(counts[name]);
        if (!spec || spec.arity === 0) {
          parsed.occurrences.push({ canonical: name, values: [] });
          pos += 1;
          continue;
        }
        const values: string[] = [];
        const attached = token.slice(pos + 1);
        if (attached.length > 0) {
          values.push(attached);
          pos = token.length;
          for (let k = 1; k < spec.arity; k += 1) {
            if (i + 1 >= tokens.length) break;
            i += 1;
            values.push(tokens[i]!);
          }
        } else {
          pos = token.length;
          for (let k = 0; k < spec.arity; k += 1) {
            if (i + 1 >= tokens.length) break;
            i += 1;
            values.push(tokens[i]!);
          }
        }
        recordDenyPathValues(parsed, spec, values);
        parsed.occurrences.push({ canonical: name, values });
        break;
      }
      i += 1;
      continue;
    }
    parsed.operands.push({ text: token, index: i });
    i += 1;
  }
  return parsed;
}

/** Whether a deny-list invocation contains any of the named options (canonical spelling). */
export function hasDenyOption(
  tokens: readonly string[],
  counts: Readonly<Record<string, DenyOptionValue>> | undefined,
  names: readonly string[]
): boolean {
  const exactNamed = tokens.slice(1).some((token) => {
    if (names.includes(token)) return true;
    if (token.startsWith("--")) {
      const eq = token.indexOf("=");
      return names.includes(eq >= 0 ? token.slice(0, eq) : token);
    }
    return false;
  });
  if (exactNamed) return true;
  if (counts === undefined) {
    // Without a value map only whole-token spellings can be matched safely.
    return false;
  }
  const parsed = parseDenyInvocation(tokens, counts);
  return parsed.occurrences.some((option) => {
    if (names.includes(option.canonical)) return true;
    const effect = normalizeDenySpec(counts[option.canonical])?.effect;
    return effect === "write" || effect === "exec";
  });
}

/** Whether an option with this exact name is present in a parsed invocation. */
export function hasParsedOption(parsed: ParsedInvocation, names: readonly string[]): boolean {
  return parsed.options.some((option) => names.includes(option.name));
}

/** Values of the named options, in argv order. */
export function parsedOptionValues(parsed: ParsedInvocation, names: readonly string[]): string[] {
  return parsed.options.filter((option) => names.includes(option.name)).flatMap((option) => option.values);
}

// ============================================================================
// sed program check
// ============================================================================

/** Index of the `delim` closing the field starting at `start`, honouring escapes; `-1` if absent. */
function skipDelimited(script: string, start: number, delim: string): number {
  let i = start;
  while (i < script.length) {
    if (script[i] === "\\") {
      i += 2;
      continue;
    }
    if (script[i] === delim) return i;
    i += 1;
  }
  return -1;
}

/** Index just past a single sed address at `i`, or `i` unchanged when no address starts here. */
function skipSedAddress(script: string, i: number): number {
  const c = script[i];
  if (c === "$") return i + 1;
  if (c === "+") {
    let j = i + 1;
    while (j < script.length && script[j]! >= "0" && script[j]! <= "9") j += 1;
    return j;
  }
  if (c !== undefined && c >= "0" && c <= "9") {
    let j = i;
    while (j < script.length && script[j]! >= "0" && script[j]! <= "9") j += 1;
    if (script[j] === "~") {
      j += 1;
      while (j < script.length && script[j]! >= "0" && script[j]! <= "9") j += 1;
    }
    return j;
  }
  if (c === "/") {
    const end = skipDelimited(script, i + 1, "/");
    return end < 0 ? script.length : end + 1;
  }
  if (c === "\\") {
    if (i + 1 >= script.length) return script.length;
    const end = skipDelimited(script, i + 2, script[i + 1]!);
    return end < 0 ? script.length : end + 1;
  }
  return i;
}

function skipSedAddresses(script: string, i: number): number {
  let j = skipSedAddress(script, i);
  if (j === i) return i;
  while (j < script.length && /\s/.test(script[j]!)) j += 1;
  if (script[j] === ",") {
    j += 1;
    while (j < script.length && /\s/.test(script[j]!)) j += 1;
    const after = skipSedAddress(script, j);
    if (after > j) j = after;
  }
  return j;
}

/**
 * Whether a sed script writes a file or executes a command. Walks sed commands properly (skips
 * addresses and `s`/`y` delimited fields) so letters inside patterns/replacements do not count.
 */
export function sedScriptMutates(script: string): boolean {
  let i = 0;
  const n = script.length;
  while (i < n) {
    while (i < n && /[\s;]/.test(script[i]!)) i += 1;
    if (i >= n) break;
    i = skipSedAddresses(script, i);
    while (i < n && /\s/.test(script[i]!)) i += 1;
    if (i >= n) break;
    const cmd = script[i];
    if (cmd === "w" || cmd === "W" || cmd === "r" || cmd === "R" || cmd === "e") return true;
    if (cmd === "s" || cmd === "y") {
      if (i + 1 >= n) return true;
      const delim = script[i + 1]!;
      const patternEnd = skipDelimited(script, i + 2, delim);
      if (patternEnd < 0) return true;
      const replacementEnd = skipDelimited(script, patternEnd + 1, delim);
      if (replacementEnd < 0) return true;
      if (cmd === "s") {
        let j = replacementEnd + 1;
        while (j < n && !/[\s;]/.test(script[j]!)) {
          const flag = script[j];
          if (flag === "w" || flag === "W" || flag === "e") return true;
          j += 1;
        }
        i = j;
        continue;
      }
      i = replacementEnd + 1;
      continue;
    }
    i += 1;
  }
  return false;
}

/** Whether a parsed sed invocation's script(s) write or execute; a missing script fails closed. */
export function sedInvocationMutates(parsed: ParsedInvocation): boolean {
  const expressions = parsedOptionValues(parsed, ["-e", "--expression"]);
  const scripts = expressions.length > 0 ? expressions : parsed.operands[0] ? [parsed.operands[0].text] : [];
  if (scripts.length === 0) return true;
  return scripts.some(sedScriptMutates);
}

// ============================================================================
// awk program check
// ============================================================================

/**
 * Whether a parsed awk invocation can execute/write/read files outside its explicit operands.
 * `-f`/`--file` are not in the allow-list, so an unknown-option rejection already covers them;
 * this also checks the program text for `system()`, pipes, redirection, `getline`, `@include`.
 */
export function awkInvocationMutates(parsed: ParsedInvocation): boolean {
  const programs = parsedOptionValues(parsed, ["-e", "--source"]);
  if (programs.length === 0) {
    const first = parsed.operands[0]?.text;
    if (first !== undefined) programs.push(first);
  }
  if (programs.length === 0) return true;
  return programs.some((program) => {
    if (program.length === 0) return true;
    if (/\bsystem\s*\(/i.test(program)) return true;
    if (/\bgetline\b/i.test(program)) return true;
    if (/\|/.test(program)) return true;
    if (/>/.test(program)) return true;
    if (/@(?:include|load)\b/i.test(program)) return true;
    return false;
  });
}
