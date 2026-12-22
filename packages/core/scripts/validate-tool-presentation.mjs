/**
 * Validation: tool presentation descriptors live with their tools.
 *
 * Run: pnpm --filter @codent/core run validate:tool-presentation
 *
 * `packages/core/src/agent/tools/presentation/builtin.ts` keeps a fallback copy
 * of the built-in presentation (a remote host that renders before the snapshot catalog
 * lands, unit tests, third-party tools reusing a built-in name). This script makes sure
 * that copy cannot drift away from the real declarations:
 *
 *   1. every built-in tool declares `present` at its definition site (`defineServerTool`
 *      / `defineClientTool` / the plan authoring factory)
 *   2. the declared values equal the fallback table entry for that name
 *   3. names that are assembled at runtime are listed in DYNAMIC_TABLE_ONLY and the
 *      list must stay accurate — a stale entry is an error
 */

import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { AgentToolService, BUILTIN_EXTENSION_ORDER, BUILTIN_TOOL_NAMES, keepsCompactRow } from "../dist/dev.mjs";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const TABLE_FILE = join(SRC, "agent/tools/presentation/builtin.ts");
const NAMES_FILE = join(SRC, "agent/tools/catalog/tool-names.ts");

/**
 * Names assembled at runtime rather than written as a `name:` literal (the lazy-tool
 * discovery surface, the code-mode entry point, and the subagent's registry-derived marker), so
 * the fallback table **is** their declaration for this parser. If one of them ever gets a literal
 * `name:` definition site it must be removed from this set — the check below enforces that.
 */
const DYNAMIC_TABLE_ONLY = new Set(["discover_tools", "execute_typescript", "begin_summary"]);

/** The plan authoring factory takes its name as a parameter, so both names share one declaration. */
const FACTORY_NAMES = ["create_plan", "update_plan"];

/**
 * Definition sites whose `name:` is a module CONSTANT rather than a string literal.
 *
 * The name↔present pairing above requires the literal, so these are resolved separately: the
 * constant's VALUE must equal the table key and the `present` block registered under it must match.
 * Listing a name here is not an exemption — a missing/incorrect declaration still fails.
 */
const CONSTANT_NAMED = new Map([
  ["computer_screenshot", { file: "agent/computer-use/extension.ts", constant: "COMPUTER_SCREENSHOT_TOOL" }],
  ["computer", { file: "agent/computer-use/extension.ts", constant: "COMPUTER_ACTION_TOOL" }],
]);

/** Resolve `name: CONST,` … `present: { … }` for one constant-named definition site. */
function collectConstantDeclaration(name, { file, constant }) {
  const src = readFileSync(join(SRC, file), "utf8");
  const literalMatch = src.match(new RegExp(`const ${constant}\\s*=\\s*"([a-z_]+)"`));
  const aliasMatch = src.match(new RegExp(`const ${constant}\\s*=\\s*BUILTIN_TOOL_NAMES\\.([A-Za-z0-9_]+)`));
  const value = literalMatch?.[1] ?? (aliasMatch ? BUILTIN_TOOL_NAMES[aliasMatch[1]] : undefined);
  if (value !== name) return undefined;
  const nameIndex = src.search(new RegExp(`name:\\s*${constant}\\s*,`));
  if (nameIndex < 0) return undefined;
  const presentMatch = src.slice(nameIndex).match(/present:\s*\{([^}]*)\}/);
  if (!presentMatch) return undefined;
  const entry = parseEntries(presentMatch[1]);
  // `[^}]*` stops at the FIRST `}`: a `present` containing an inline object/function body would be
  // cut in half and parse to `{}`, which used to read as "declared with no fields" and pass. A
  // non-empty `category` is the minimum a real declaration carries, so an empty parse is a failure.
  if (Object.keys(entry).length === 0) return undefined;
  return { ...entry, file };
}

function walk(dir) {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? walk(path) : path.endsWith(".ts") ? [path] : [];
  });
}

/** Parse `name: "x", present: { ... }` (or `name, present: { ... }`) from the sources. */
function collectDeclarations() {
  const declared = new Map();
  for (const file of walk(SRC)) {
    if (file === TABLE_FILE) continue;
    const src = readFileSync(file, "utf8");
    const re = /\bname(?::\s*(?:"([a-z_]+)"|BUILTIN_TOOL_NAMES\.([A-Za-z0-9_]+))|),\s*\n\s*present:\s*\{([^}]*)\}/g;
    for (const [, literalName, constantKey, body] of src.matchAll(re)) {
      if (constantKey && !BUILTIN_TOOL_NAMES[constantKey]) {
        throw new Error(`unknown BUILTIN_TOOL_NAMES.${constantKey} in ${file}`);
      }
      const entry = parseEntries(body);
      const resolvedName = literalName ?? (constantKey ? BUILTIN_TOOL_NAMES[constantKey] : undefined);
      const names = resolvedName ? [resolvedName] : FACTORY_NAMES;
      for (const name of names) declared.set(name, { ...entry, file });
    }
  }
  return declared;
}

function parseEntries(body) {
  const entry = {};
  // Keys are identifiers; values are strings or booleans. The old `"([a-z]+)"` value pattern
  // silently dropped any value with a dot or an uppercase letter (`summary: …`), so
  // such an entry was compared with a missing field instead of the real one.
  for (const [, key, value] of body.matchAll(/([A-Za-z_$][\w$]*):\s*("([^"]*)"|true|false)/g)) {
    entry[key] = value.startsWith('"') ? value.replaceAll('"', "") : value === "true";
  }
  return entry;
}

/** Parse the fallback table from its source (it is not part of the public API). */
function collectTable() {
  const src = readFileSync(TABLE_FILE, "utf8");
  const table = new Map();
  for (const [, name, body] of src.matchAll(/^\s{2}([a-z_]+):\s*\{([^}]*)\},$/gm)) {
    table.set(name, parseEntries(body));
  }
  return table;
}

const table = collectTable();
const declared = collectDeclarations();
assert.ok(table.size > 20, `fallback table parsed (${table.size} entries)`);

/**
 * The canonical built-in name union.
 *
 * The table is keyed by `BuiltinToolName`, so a MISSING entry still compiles (it is a `Partial`).
 * Without this direction a new built-in that declared `present` at its definition site but forgot
 * the fallback entry passed both this script and `validate:builtin-tool-names` (whose `expected`
 * set is the union of the table and the declarations).
 */
function collectBuiltinNames() {
  const src = readFileSync(NAMES_FILE, "utf8");
  const names = new Set();
  for (const [, value] of src.matchAll(/^\s{2}[A-Za-z_$][\w$]*:\s*"([a-z_]+)",$/gm)) names.add(value);
  return names;
}

const builtinNames = collectBuiltinNames();
assert.ok(builtinNames.size > 30, `BUILTIN_TOOL_NAMES parsed (${builtinNames.size} names)`);

const problems = [];
for (const [name, expected] of table) {
  const actual =
    declared.get(name) ??
    (CONSTANT_NAMED.has(name) ? collectConstantDeclaration(name, CONSTANT_NAMED.get(name)) : undefined);
  if (!actual) {
    if (!DYNAMIC_TABLE_ONLY.has(name)) problems.push(`${name}: no \`present\` declaration found`);
    continue;
  }
  if (DYNAMIC_TABLE_ONLY.has(name)) {
    problems.push(`${name}: declared in ${actual.file}, remove it from DYNAMIC_TABLE_ONLY`);
  }
  for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    if (key === "file") continue;
    if (expected[key] !== actual[key]) {
      problems.push(`${name}.${key}: declared ${actual[key]}, fallback table says ${expected[key]}`);
    }
  }
}

for (const name of builtinNames) {
  if (!table.has(name)) problems.push(`${name}: in BUILTIN_TOOL_NAMES but missing from the fallback table`);
}
for (const name of table.keys()) {
  if (!builtinNames.has(name)) problems.push(`${name}: in the fallback table but not in BUILTIN_TOOL_NAMES`);
}

assert.equal(problems.length, 0, `presentation drift:\n  ${problems.join("\n  ")}`);

// Row policy (`keepsCompactRow`): a result renderer is full-display content, not a keep-row flag.
// A built-in with a `text` body must fold in compact display; an extension tool's `text` is its
// whole result, so it keeps its row; `keepRow` always wins.
{
  const body = { category: "searches", text: () => "3 matches" };
  assert.equal(
    keepsCompactRow("session_search", () => body),
    false,
    "a built-in's result renderer folds in compact display"
  );
  assert.equal(
    keepsCompactRow("tree", () => body),
    false,
    "the tree body folds like any other built-in output"
  );
  assert.equal(
    keepsCompactRow("ext_echo", () => body),
    true,
    "an extension tool's result renderer keeps its row (the text is its whole result)"
  );
  assert.equal(
    keepsCompactRow("todo", () => ({ category: "other", keepRow: true, text: () => "x" })),
    true,
    "keepRow always keeps the row"
  );
  // A tool that SHADOWS a built-in name is an extension: its `text` is its whole result, so it
  // keeps its row. The default (name-table) predicate cannot see that; a host passes the session's
  // `isBuiltinTool`, which is why the predicate is a parameter.
  assert.equal(
    keepsCompactRow(
      "tree",
      () => body,
      () => false
    ),
    true,
    "a shadowing extension's result renderer keeps its row when the identity says extension"
  );
  assert.equal(
    keepsCompactRow(
      "ext_echo",
      () => body,
      () => true
    ),
    false,
    "the identity, not the name, decides: an incumbent 'extension name' folds"
  );
}
// ============================================================================
// "Built-in" for RENDERING includes core's own extensions
// ============================================================================
// LSP / skills / memory / code-mode / computer-use register through `ctx.registerTool`, so their
// owner is the extension even though the tool is core's own. Reading `isIncumbent` for the
// rendering contract classified every one of them as a third-party extension: their `text` never
// folded in compact mode (contradicting the rule in `row-rules.ts`) and the built-in header
// `summary` was never merged, so `lsp_diagnostics` lost its "N errs" line.
{
  const def = (name) => ({
    name,
    description: "probe",
    inputSchema: { type: "object" },
    execute: async () => ({}),
    present: { category: "searches", text: () => "body" },
  });

  const coreOwned = new AgentToolService();
  coreOwned.register(def("lsp_diagnostics"), { ownerId: "codent-lsp", builtin: true });
  assert.equal(
    coreOwned.isCoreImplementation("lsp_diagnostics"),
    true,
    "a core-shipped extension's registration is a built-in IMPLEMENTATION"
  );
  assert.equal(
    typeof coreOwned.resolvePresentation("lsp_diagnostics")?.summary,
    "function",
    "the built-in table's summary is merged for core's own extension tools"
  );

  // A USER extension shadowing the same name must stay an extension: its `text` is its whole
  // result, so folding it would hide the output, and it must not inherit the built-in schema.
  const userOwned = new AgentToolService();
  userOwned.register(def("lsp_diagnostics"), { ownerId: "my-ext" });
  assert.equal(userOwned.isCoreImplementation("lsp_diagnostics"), false);
  assert.equal(
    userOwned.resolvePresentation("lsp_diagnostics")?.summary,
    undefined,
    "a shadowing user extension does not inherit the built-in summary"
  );

  // DECLARING the built-in dispatch order is not ownership. This case does not reproduce a HEAD
  // defect — it pins the REJECTED alternative (keying ownership on `rank.order`), because the
  // shipped `write-extension` skill recommends `order: -100` to every third-party author. Under that
  // mistaken predicate a user extension borrowed the descriptor of a name it shadows, which also
  // flipped plan mode's read/write classification.
  const disguised = new AgentToolService();
  disguised.register(def("read_file"), {
    ownerId: "my-ext",
    rank: { order: BUILTIN_EXTENSION_ORDER, seq: 1 },
  });
  assert.equal(
    disguised.isCoreImplementation("read_file"),
    false,
    "dispatch order cannot make a third-party registration 'core's own'"
  );
  assert.equal(
    disguised.resolvePresentation("read_file")?.summary,
    undefined,
    "and it cannot borrow the built-in descriptor of the name it shadows"
  );

  // The presentation CATALOG is what remote hosts and the app read (`origin`), so the predicate has
  // to be the same one there — a divergence made local and remote render the same row differently.
  assert.equal(
    coreOwned.catalog().find((entry) => entry.name === "lsp_diagnostics")?.origin,
    "builtin",
    "a core-shipped extension's tool is published as builtin"
  );
  assert.equal(
    disguised.catalog().find((entry) => entry.name === "read_file")?.origin,
    "extension",
    "and declaring the built-in order does not change that"
  );
  // Row policy follows the same answer: a core-owned body folds; a shadowing extension's text is its
  // whole result and keeps its row.
  assert.equal(
    keepsCompactRow(
      "lsp_diagnostics",
      (name) => coreOwned.resolvePresentation(name),
      (name) => coreOwned.isCoreImplementation(name)
    ),
    false,
    "a core-shipped extension's body folds in compact display"
  );
  assert.equal(
    keepsCompactRow(
      "read_file",
      (name) => disguised.resolvePresentation(name),
      (name) => disguised.isCoreImplementation(name)
    ),
    true,
    "a shadowing extension keeps its row"
  );
}

// ============================================================================
// Wiring: bootstrap marks core's own extensions
// ============================================================================
// `isCoreImplementation` reads the registration's `builtin` flag, which the runner derives from
// the API marker. A forgotten wrap therefore silently reverts LSP / memory / skills rows to
// "third-party" — the exact regression this file guards — so the wiring is pinned too.
{
  const bootstrapSource = readFileSync(join(SRC, "managers/agent-bootstrap.ts"), "utf8");
  for (const factory of [
    "createLspExtension",
    "createSkillsExtension",
    "createMemoryExtension",
    "createCodeModeExtension",
    "createComputerUseExtension",
    "createJobsExtension",
  ]) {
    assert.ok(
      new RegExp(`markBuiltinExtension\\(\\s*${factory}\\(`).test(bootstrapSource),
      `${factory} must be marked as a core-shipped extension`
    );
  }
  // MCP tools are third-party schemas (`mcp__…`) with no built-in table entry. Marking the extension
  // is still required: the marker is ALSO the equal-order tie-break in `dispatch-order`, and because
  // built-ins load LAST an UNMARKED built-in wins an equal `order` outright — which is exactly how a
  // user extension declaring `order: -100` (the value the shipped `write-extension` skill teaches)
  // was buried under `/mcp`.
  assert.ok(
    /markBuiltinExtension\(\s*createMcpExtension\(/.test(bootstrapSource),
    "the MCP extension is marked for dispatch order (its tools still keep their declared presentation)"
  );
  // The RENDERING side of that marker is asserted where the descriptor actually exists
  // (`validate:mcp-tool-presentation`: `present.keepRow === true`, `present.text === undefined`, and
  // `keepsCompactRow(..., () => true)`), because `isBuiltinTool("mcp__…")` is now true. A source-shape
  // regex here would break on a correct refactor (moving `present` into its own module).

  // The mark is only half the chain — the flag has to travel through three more hops. TS allows a
  // callback to ignore an extra argument, so dropping any of these compiles and silently reverts the
  // rendering to "extension".
  const runnerSource = readFileSync(join(SRC, "agent/extension/runner.ts"), "utf8");
  assert.match(
    runnerSource,
    /onRegisterTool\?\.\(def, ownerId, rank, this\.isBuiltinExtensionId\(extensionId\)\)/,
    "the runner forwards the marker to the registration callback"
  );
  assert.match(
    bootstrapSource,
    /onRegisterTool: \(def, ownerId, rank, builtin\)[\s\S]{0,120}?publishCatalog: false, builtin\s*\}\)/,
    "the bootstrap hands it to the tool service"
  );
  const toolServiceSource = readFileSync(join(SRC, "managers/services/agent-tool-service.ts"), "utf8");
  assert.match(
    toolServiceSource,
    /registry\.register\(def\.name, serverTool, ctx\.ownerId, ctx\.rank, ctx\.builtin\)/,
    "the tool service carries it into the registry entry"
  );
}

console.log(
  `validate-tool-presentation: ok — ${table.size - DYNAMIC_TABLE_ONLY.size} declared at definition sites, ` +
    `${DYNAMIC_TABLE_ONLY.size} dynamic (table-owned)`
);
