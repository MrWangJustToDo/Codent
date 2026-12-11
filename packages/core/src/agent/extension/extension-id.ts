/**
 * The one extension-id grammar.
 *
 * An id is recovered from `<ctx kind="ext:<id>[:<name>]">` text, so a space or a `>` in it breaks
 * envelope parsing and gets persisted into the session. Loading and enabling refuse such an id; the
 * DISABLE path used to write a notice without checking, which is why this lives in one module both
 * sides can import (runner and turn-context) instead of a third copy of the regex.
 */
export const EXTENSION_ID_RE = /^[A-Za-z][A-Za-z0-9._/-]*$/;

/**
 * Whether `value` is a well-formed extension id.
 *
 * The type check is not redundant with the grammar: `RegExp.test` coerces its argument, so
 * `undefined` becomes the literal `"undefined"` — which PASSES, registers tools, and then can never
 * be matched by `extensions.find((e) => e.api.id === id)`, leaving an extension that cannot be
 * disabled (and a second id-less extension collides on the same context key). JS extensions have no
 * compile-time check, so this is where their id is validated.
 */
export function isExtensionId(value: unknown): value is string {
  return typeof value === "string" && EXTENSION_ID_RE.test(value);
}
