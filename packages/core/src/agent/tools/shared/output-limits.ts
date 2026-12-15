/** Default limits for tool output truncation and file materialisation. */
export const OUTPUT_LIMITS = {
  /**
   * Ceiling on content ACCUMULATED across one result's items — grep matches, a tree, a
   * session-read page. Several items share this budget, so it is the smaller content ceiling.
   */
  MAX_CONTENT_CHARS: 50000,
  /**
   * Ceiling on the rendered content of ONE result — a `read_file` page, a `webfetch` extract.
   * These turn over a single body rather than sharing a budget, so they carry more.
   */
  MAX_RESULT_CONTENT_CHARS: 100000,
  /** Maximum items in arrays (files, entries, matches, etc.) */
  MAX_ARRAY_ITEMS: 500,
  /** Maximum characters per line */
  MAX_LINE_CHARS: 2000,
  /**
   * Ceiling on the bytes a file-read tool will materialise, whatever the file kind (text, PDF,
   * image). A whole-file read is inherent to line accounting, so this is a MEMORY bound, not an
   * output-length one — kept here so the read tools share one "too large to read" boundary.
   */
  MAX_FILE_READ_BYTES: 10 * 1024 * 1024,
  /**
   * Ceiling on the pixels an image may DECLARE before anything decodes it.
   *
   * A file's byte size says nothing about what decoding it costs: a 1 KB PNG can declare
   * 50000x50000, i.e. 2.5 gigapixels and ~10 GB once expanded. `MAX_FILE_READ_BYTES` therefore
   * cannot bound an image, so the declared dimensions are checked first. Above any photograph that
   * fits the byte ceiling (a 50 MP camera JPEG is ~8192x6144), far below a bomb.
   */
  MAX_IMAGE_PIXELS: 50_000_000,
  /** Ceiling on one image SIDE, which also catches a degenerate 1xN declaration. */
  MAX_IMAGE_DIMENSION: 16_384,
} as const;

/**
 * Truncate a string from the end (or the start) with an indicator of what was dropped.
 *
 * Scoped to TOOL OUTPUT on purpose (hence the name): it inserts a newline before the marker and
 * reports the drop count, which is not the general character-truncation contract. That one lives in
 * `utils/text-truncation.ts` (`truncateText`, with the shared omission marker).
 *
 * ⚠️ Never apply this to text that is about to be spilled for the model. The tool-output contract is
 * "bounded preview + a path to the full output" ({@link maybeCacheOutput}): spilling a body this
 * function already cut produces a file that stops exactly where the display did, while the preview
 * still says "Full output saved to …". Two legitimate shapes exist —
 *   - spill the UNtruncated text and let the preview bound it (`read_file` on the path is the way to
 *     the rest), or
 *   - the source already owns the full copy and the pointer names it (a background job log: cut the
 *     inline body, then append the `log:` line AFTER the cut — see `formatCommandBody`).
 */
export function truncateToolOutput(
  str: string,
  maxLength: number,
  fromEnd = false
): { text: string; truncated: boolean } {
  const limit = Number.isFinite(maxLength)
    ? Math.max(0, Math.floor(maxLength))
    : maxLength === Number.POSITIVE_INFINITY
      ? str.length
      : 0;
  if (str.length <= limit) {
    return { text: str, truncated: false };
  }

  if (fromEnd) {
    // `slice(-0)` returns the whole string; use an explicit zero branch so a zero budget keeps
    // nothing (the marker still reports how much was dropped).
    const kept = limit === 0 ? "" : str.slice(str.length - limit);
    return {
      text: `[...truncated ${str.length - limit} chars from start...]\n${kept}`,
      truncated: true,
    };
  } else {
    return {
      text: `${str.slice(0, limit)}\n[...truncated ${str.length - limit} chars...]`,
      truncated: true,
    };
  }
}
