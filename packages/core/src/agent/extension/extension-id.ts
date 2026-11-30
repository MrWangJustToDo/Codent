/**
 * The one extension-id grammar.
 *
 * An id is recovered from `<ctx kind="ext:<id>[:<name>]">` text, so a space or a `>` in it breaks
 * envelope parsing and gets persisted into the session. Loading and enabling refuse such an id; the
 * DISABLE path used to write a notice without checking, which is why this lives in one module both
 * sides can import (runner and turn-context) instead of a third copy of the regex.
 */
export const EXTENSION_ID_RE = /^[A-Za-z][A-Za-z0-9._/-]*$/;
