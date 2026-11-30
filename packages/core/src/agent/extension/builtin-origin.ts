/**
 * Marks a core-shipped extension — the ONE answer to "is this tool core's own".
 *
 * Two different questions share the word "built-in", and conflating them caused a real regression:
 *
 * - {@link AgentToolRegistry.isIncumbent} answers "is the SEEDED implementation still live", which is
 *   what approval/policy need (a shadowing extension must not inherit the built-in's output schema).
 * - The RENDERING question is "may the built-in table describe this row, and is its `text` a body
 *   rather than the whole result". Core's own extensions (LSP / skills / memory / code-mode /
 *   computer-use) register through `ctx.registerTool`, so they are not incumbents while still being
 *   core-owned. MCP is deliberately NOT marked: its tools are server-defined names with no entry in
 *   the built-in table and their own `present` descriptor, so the marker would only change their
 *   catalog origin with no rendering benefit.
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
  Object.defineProperty(api, BUILTIN_EXTENSION, { value: true, configurable: false });
  return api;
}

/** Whether this extension API is core's own (see {@link markBuiltinExtension}). */
export function isBuiltinExtension(api: object): boolean {
  return (api as Record<symbol, unknown>)[BUILTIN_EXTENSION] === true;
}
