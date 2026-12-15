/**
 * Shared `<memory>` XML block rendering.
 *
 * The memory read tool, `/memory` injection and per-turn retrieval selection all expose a memory
 * to the model under the same envelope. One renderer keeps escaping and field order consistent.
 *
 * Attributes use XML attribute escaping (`&`, `<`, `"`, `'`); description/content use XML text
 * escaping (`&`, `<`). `>` is left literal: XML text and quoted attributes do not require it to be
 * escaped, and escaping it inflated every comparison/arrow five-fold in prompt bytes and made the
 * transcript show `&gt;` for ordinary text. A memory body is still escaped for `&` and `<`, which
 * is what makes `</memory>`, a forged `<ctx>` shell, HTML/XML examples and code comparisons inert
 * without needing a tag allowlist. Models read standard XML entities (`&lt;`/`&amp;`) routinely;
 * code blocks keep their line structure. `user-message-segments.ts` decodes the leading block's
 * attributes so the transcript chip shows the original name/type, not the entities.
 */

export interface MemoryBlockFields {
  name: string;
  type: string;
  description: string;
  content: string;
}

/** Escape a memory body/description for XML text (`&` and `<` only; `>` stays readable). */
export function escapeXmlText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;");
}

function escapeXmlAttribute(value: string): string {
  return escapeXmlText(value).replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

export function formatMemoryBlock(memory: MemoryBlockFields): string {
  const name = escapeXmlAttribute(memory.name);
  const type = escapeXmlAttribute(memory.type);
  const description = escapeXmlText(memory.description);
  const content = escapeXmlText(memory.content);
  return `<memory name="${name}" type="${type}">\n${description}\n\n${content}\n</memory>`;
}
