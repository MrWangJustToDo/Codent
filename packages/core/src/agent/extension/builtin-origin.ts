/**
 * Marks a core-shipped extension — the ONE answer to "is this tool core's own".
 *
 * Two different questions share the word "built-in", and conflating them caused a real regression:
 *
 * - {@link AgentToolRegistry.isIncumbent} answers "is the SEEDED implementation still live", which is
 *   what approval/policy need (a shadowing extension must not inherit the built-in's output schema).
 * - The RENDERING question is "may the built-in table describe this row, and is its `text` a body
 *   rather than the whole result". Core's own extensions (LSP / skills / memory / code-mode /
 *   computer-use / MCP / jobs) register through `ctx.registerTool`, so they are not incumbents while
 *   still being core-owned. MCP's tools are server-defined names with their own `present` descriptor,
 *   so for RENDERING the marker changes nothing (the table has no entry for those names and the
 *   declared descriptor wins) — but it is marked anyway, because this marker is also the equal-order
 *   tie-break in `dispatch-order.ts`, and because built-ins load LAST an unmarked built-in WINS an
 *   equal `order` outright — which is how a user extension declaring the same `order` (the value the
 *   shipped `write-extension` skill teaches) was buried under `/mcp`.
 *
 *   Marking MCP does have two inert side effects worth naming, because "no rendering benefit" is not
 *   the same as "no effect at all": host-side `isBuiltinTool("mcp__…")` now answers true (inert today
 *   only because MCP declares `keepRow: true` and no `text`), and a catalog row's `origin` reads
 *   `builtin` instead of `extension`. The safety on the render path is narrower than "every consumer
 *   guards on the name": `ToolOutputView` asks `isBuiltinTool(name)` and then calls
 *   `formatToolOutput(output, name)`, so what keeps an MCP row safe is that formatter's NAME-keyed
 *   switch having no `mcp__…` case (its `default` is the empty string) plus MCP outputs being
 *   objects/arrays rather than raw strings.
 *
 * Dispatch order is NOT a usable answer. `BUILTIN_EXTENSION_ORDER` is a value any extension may
 * declare, and the shipped `write-extension` skill teaches exactly that (`order: -100`), so keying
 * ownership on `rank.order` let a THIRD-PARTY extension borrow the built-in descriptor for a name it
 * shadowed — which also flipped plan mode's read/write classification (a tool that declared no
 * presentation is treated as workspace-editing; borrowing `category: "reads"` stopped it being
 * blocked while planning).
 *
 * The mark lives on the API object, under a module-private symbol. It is applied where core builds
 * its own extensions (`agent-bootstrap`), so no extension module can opt itself in — including by
 * declaring the built-in order.
 */
const BUILTIN_EXTENSION = Symbol("codent.builtinExtension");

/** Mark a core-shipped extension API. Applied by bootstrap, not by the extension modules. */
export function markBuiltinExtension<T extends object>(api: T): T {
  // Idempotent: the property is non-configurable, so a second `defineProperty` on the same object
  // throws `Cannot redefine property`. A throw here is swallowed by bootstrap's per-extension
  // try/catch, so the built-in would disappear from the session with one `failed` row and no other
  // clue — the failure mode is silent by construction.
  if (!isBuiltinExtension(api)) {
    Object.defineProperty(api, BUILTIN_EXTENSION, { value: true, configurable: false });
  }
  return api;
}

/** Whether this extension API is core's own (see {@link markBuiltinExtension}). */
export function isBuiltinExtension(api: object): boolean {
  return (api as Record<symbol, unknown>)[BUILTIN_EXTENSION] === true;
}
