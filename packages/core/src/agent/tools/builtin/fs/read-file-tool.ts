import { z } from "zod";

import { estimateImageInputTokens, tryReadImageDimensions } from "../../../../models/estimate-image-tokens.js";
import { formatByteSize } from "../../../../utils/byte-size.js";
import { utf8ByteLength } from "../../../../utils/bytes.js";
import { compareCodeUnits } from "../../../../utils/code-unit-order.js";
import { readTextPieces } from "../../../../utils/read-text-pieces.js";
import { truncateText } from "../../../../utils/text-truncation.js";
import { charUnitsForTokens, estimateCharUnits, charUnitsPrefixLength } from "../../../compaction/token-estimator.js";
import { defaultMimeForPartType } from "../../../media/types.js";
import { defineServerTool } from "../../runtime/define-tool.js";
import { OUTPUT_LIMITS } from "../../shared/output-limits.js";
import { extractPdfText } from "../../shared/pdf.js";
import { toolOutputBaseSchema } from "../../shared/schemas.js";
import { getFile, withDuration } from "../../shared/tool-result.js";

import { BINARY_PROBE_BYTES, detectReadFileType, headProbeSample, isBinaryContent } from "./read/detect.js";
import { formatReadFileToolResult } from "./read/format-result.js";
import { scanTextWindow } from "./read/window.js";

import type { TextWindowResult } from "./read/window.js";
import type { FileStat } from "../../../../env/types.js";
import type { UsageTracker } from "../../../../runtime-types/hosts.js";

// ============================================================================
// Constants
// ============================================================================

/**
 * The shared caps (see `shared/output-limits`): the per-result content ceiling, the per-line
 * truncation width, and the byte ceiling this tool will actually read from disk. They live in one
 * place so a `read_file` page and a `webfetch` extract cannot drift apart, and so the MEMORY bound
 * (`MAX_FILE_READ_BYTES`, the whole-file read a text/PDF/image needs) stays visibly distinct from
 * the OUTPUT bound.
 */
const { MAX_RESULT_CONTENT_CHARS, MAX_LINE_CHARS, MAX_FILE_READ_BYTES, MAX_IMAGE_PIXELS, MAX_IMAGE_DIMENSION } =
  OUTPUT_LIMITS;

/** Default line limit when not specified */
const DEFAULT_LINE_LIMIT = 2000;

// ============================================================================
// Output Schema
// ============================================================================

export const readFileOutputSchema = z.discriminatedUnion("type", [
  // Text file output
  z.object({
    type: z.literal("text"),
    path: z.string().describe("The file path that was read."),
    content: z.string().describe("The file content with line numbers."),
    totalLines: z.number().describe("Total number of lines in the file."),
    startLine: z.number().describe("Starting line number (1-indexed)."),
    endLine: z.number().describe("Ending line number (inclusive)."),
    truncated: z.boolean().describe("Whether content was truncated."),
    durationMs: z.number().describe("Execution duration in milliseconds."),
    ...toolOutputBaseSchema.shape,
  }),
  // Directory output
  z.object({
    type: z.literal("directory"),
    path: z.string().describe("The directory path that was read."),
    entries: z.array(z.string()).describe("List of entries (files and directories)."),
    totalEntries: z.number().describe("Total number of entries."),
    truncated: z.boolean().describe("Whether entries were truncated."),
    durationMs: z.number().describe("Execution duration in milliseconds."),
    ...toolOutputBaseSchema.shape,
  }),
  // Image output
  z.object({
    type: z.literal("image"),
    path: z.string().describe("The image file path."),
    mimeType: z.string().describe("MIME type of the image."),
    base64: z.string().describe("Base64 encoded image data."),
    size: z.number().describe("File size in bytes."),
    durationMs: z.number().describe("Execution duration in milliseconds."),
    ...toolOutputBaseSchema.shape,
  }),
  // PDF output
  z.object({
    type: z.literal("pdf"),
    path: z.string().describe("The PDF file path."),
    base64: z.string().describe("Base64 encoded PDF data."),
    size: z.number().describe("File size in bytes."),
    /** Plain-text layer when extractable (Completions-friendly). */
    extractedText: z.string().optional().describe("Extracted PDF text when available."),
    pageCount: z.number().int().optional().describe("Number of PDF pages when known."),
    durationMs: z.number().describe("Execution duration in milliseconds."),
    ...toolOutputBaseSchema.shape,
  }),
]);

export type ReadFileOutput = z.infer<typeof readFileOutputSchema>;

// ============================================================================
// Streamed text reading
// ============================================================================

/** Re-yield the pieces already consumed for the binary probe, then the rest of the read. */
async function* withPrefix(consumed: string[], rest: AsyncIterator<string>): AsyncGenerator<string> {
  for (const piece of consumed) yield piece;
  for (;;) {
    const next = await rest.next();
    if (next.done) return;
    yield next.value;
  }
}

// ============================================================================
// Tool Factory
// ============================================================================

/**
 * Creates a read-file tool for reading file and directory contents.
 *
 * This tool reads file contents and supports multiple file types:
 * - Text files: Returns content with line numbers, supports offset/limit pagination
 * - Directories: Returns list of entries
 * - Images: Returns base64 encoded data for LLM vision capabilities
 * - PDFs: Returns base64 encoded data for document analysis
 *
 * A binary file, an image/PDF over the decode limit, and (on a host WITHOUT streaming range reads) an
 * oversized text file are REJECTED — the tool throws and the framework settles it as the standard
 * `{ error }` result, which is why `readFileOutputSchema` has no `error` member. A host that provides
 * `readFileRange` streams an oversized TEXT file instead: the byte ceiling below becomes a fallback
 * for it rather than a refusal.
 */
export const createReadFileTool = ({ usage }: { usage?: UsageTracker } = {}) => {
  const getRemainingTokenBudget = (): number => {
    if (!usage) return Infinity;
    const limit = usage.getTokenLimit();
    if (limit <= 0) return Infinity;
    // Context fill, not the raw input field — an exclusive-cache upstream reports only the
    // cache-miss part there, which would vastly overstate the remaining budget.
    const used = usage.getContextFillTokens();
    return Math.max(0, Math.floor((limit - used) * 0.8));
  };

  return defineServerTool({
    name: "read_file",
    present: { category: "reads" },
    // Declared, not just described: this is the only content tool that returned an unshaped object,
    // so the "every tool has `cachedOutputPath`" contract and the host-side output shape had nothing
    // to check against. The variants below match the four shapes `execute` returns (duration and
    // `cachedOutputPath` come from `withDuration`).
    outputSchema: readFileOutputSchema,
    description: `Read the contents of a file or directory.

Supports multiple file types:
- **Text files**: Returns content with line numbers. Use offset/limit for large files.
- **Directories**: Returns list of entries (files and subdirectories).
- **Images** (.png, .jpg, .jpeg, .gif, .webp): Returns image for visual analysis.
- **PDFs**: Returns PDF document for analysis.
- **Binary files**: Cannot be read (audio, video, archives, executables, etc.)

For text files, each line is prefixed with its line number (1-indexed).
Use the offset parameter to read from a specific line, and limit to control how many lines to read.

IMPORTANT: Reading images adds significant data to context. Avoid reading more than 2-3 images in a single turn. If you need to process many images, do them in separate turns.`,

    inputSchema: z.object({
      path: z.string().describe("The path to the file or directory to read, relative to the project root."),
      offset: z
        .number()
        .int({ message: "offset: must be an integer" })
        .min(1, { message: "offset: must be >= 1 (1-indexed)" })
        .optional()
        .describe("The line number to start reading from (1-indexed). Only for text files. Defaults to 1."),
      limit: z
        .number()
        .int({ message: "limit: must be an integer" })
        .min(1, { message: "limit: must be >= 1" })
        .optional()
        .describe(
          "The maximum number of lines to read. Only for text files. Defaults to 2000. Use smaller values for targeted reading."
        ),
    }),

    execute: async ({ path: filePath, offset, limit }, { coreEnv }) => {
      const result = await withDuration(async () => {
        const fsys = coreEnv.fs;

        // Check if file/directory exists
        const exists = await fsys.exists(filePath);
        if (!exists) {
          // Try to find similar files for suggestion
          const envPath = coreEnv.path;
          const dir = envPath.dirname(filePath);
          const base = envPath.basename(filePath).toLowerCase();
          let suggestion = "";

          try {
            const dirExists = await fsys.exists(dir);
            if (dirExists) {
              const entries = await fsys.readdir(dir);
              const similar = entries
                .filter((e) => e.name.toLowerCase().includes(base) || base.includes(e.name.toLowerCase().split(".")[0]))
                .slice(0, 3)
                .map((e) => envPath.join(dir, e.name));

              if (similar.length > 0) {
                suggestion = `\n\nDid you mean one of these?\n${similar.join("\n")}`;
              }
            }
          } catch {
            // Ignore errors when looking for suggestions
          }

          throw new Error(`File not found: ${filePath}${suggestion}`);
        }

        // Get file stats if available
        let stat: FileStat | undefined;
        if (fsys.stat) {
          try {
            stat = await fsys.stat(filePath);
          } catch {
            // stat not available, continue without it
          }
        }

        // Detect file type
        const fileTypeInfo = await detectReadFileType(coreEnv, filePath, stat);

        // Handle directory
        if (fileTypeInfo.type === "directory") {
          const entries = await fsys.readdir(filePath);
          const sortedEntries = entries
            .map((e) => (e.type === "directory" ? `${e.name}/` : e.name))
            .sort(compareCodeUnits);

          const startIdx = (offset ?? 1) - 1;
          const effectiveLimit = limit ?? DEFAULT_LINE_LIMIT;
          const slicedEntries = sortedEntries.slice(startIdx, startIdx + effectiveLimit);
          const truncated = startIdx + slicedEntries.length < sortedEntries.length;

          return {
            type: "directory" as const,
            path: filePath,
            entries: slicedEntries,
            totalEntries: sortedEntries.length,
            truncated,
          };
        }

        // Handle binary files (error)
        if (fileTypeInfo.type === "binary") {
          throw new Error(
            `Cannot read binary file: ${filePath}. This tool cannot read binary files like audio, video, archives, or executables.`
          );
        }

        // Handle images
        if (fileTypeInfo.type === "image") {
          // Skip image data if model doesn't support vision
          if (usage && !usage.hasCapability("vision")) {
            throw new Error(
              `Cannot analyze image: ${filePath} (${fileTypeInfo.mimeType}). The current model does not support vision — image content cannot be read.`
            );
          }

          // Same pre-read gate as the text and PDF branches: the whole image is materialised
          // before the vision-token budget is consulted, so an oversized one must be refused on
          // its stat'd size or it OOMs first.
          if (stat && stat.size > MAX_FILE_READ_BYTES) {
            throw new Error(
              `Image too large to read: ${formatByteSize(stat.size)} (max ${formatByteSize(MAX_FILE_READ_BYTES)})`
            );
          }

          const buffer = await fsys.readFile(filePath, "buffer");

          // Budget against vision-token estimate (not base64-as-text).
          let data = buffer;
          let mimeType = fileTypeInfo.mimeType || defaultMimeForPartType("image");
          let dimensions = tryReadImageDimensions(data);

          // The byte ceiling above says nothing about what DECODING costs: a 1 KB PNG can declare
          // 50000x50000, i.e. ~10 GB once expanded, and both `resizeImage` and the model's own
          // decoder would allocate it. Reject a declared size no decode should attempt, before
          // anything decodes. A format whose dimensions are unreadable (WebP/AVIF) is left with the
          // byte ceiling as its only bound.
          if (dimensions) {
            const side = Math.max(dimensions.width, dimensions.height);
            const pixels = dimensions.width * dimensions.height;
            if (side > MAX_IMAGE_DIMENSION || pixels > MAX_IMAGE_PIXELS) {
              throw new Error(
                `Image too large to decode: ${dimensions.width}x${dimensions.height} ` +
                  `(max ${MAX_IMAGE_DIMENSION}px per side, ${MAX_IMAGE_PIXELS / 1_000_000} megapixels). ` +
                  `Downscale the image and read the smaller copy.`
              );
            }
          }
          let estimatedTokens = estimateImageInputTokens(data.length, dimensions);
          const remainingTokens = getRemainingTokenBudget();

          // Downscale/compress oversized images to fit the vision-token budget
          // instead of rejecting outright (optional CoreEnv capability — Node
          // hosts implement it via sharp; browsers/WebContainer degrade to reject).
          if (estimatedTokens > remainingTokens) {
            const resized = await coreEnv.resizeImage?.(data, { maxWidth: 1024, quality: 80 });
            if (resized && resized.length > 0 && resized.length < data.length) {
              data = resized;
              mimeType = "image/jpeg";
              dimensions = tryReadImageDimensions(data);
              estimatedTokens = estimateImageInputTokens(data.length, dimensions);
            }
          }

          if (estimatedTokens > remainingTokens) {
            const dimLabel = dimensions ? `${dimensions.width}x${dimensions.height}` : "unknown size";
            throw new Error(
              `Skipping image to avoid context overflow: ${formatByteSize(buffer.length)} image (${dimLabel}) would use ~${estimatedTokens} vision tokens, but only ~${remainingTokens} tokens remain in budget. Try reading fewer images per turn.`
            );
          }

          const base64 = coreEnv.base64Encode(data);

          return {
            type: "image" as const,
            path: filePath,
            mimeType,
            base64,
            size: data.length,
          };
        }

        // Handle PDFs
        if (fileTypeInfo.type === "pdf") {
          // Completions cannot embed PDF binaries on the wire; we extract text for those
          // models. Anthropic (and similar) also receive the `document` part via toModelOutput.
          //
          // Gate on `stat.size` BEFORE reading. The `buffer.length` guard below can only fire
          // once the whole file is already in memory, so on its own it cannot stop an oversized
          // PDF from OOMing the process; it is kept as the fallback for hosts whose `stat` is
          // unavailable (the `:182` try/catch) and as a defence against a stale size.
          if (stat && stat.size > MAX_FILE_READ_BYTES) {
            throw new Error(
              `PDF file too large: ${formatByteSize(stat.size)} (max ${formatByteSize(MAX_FILE_READ_BYTES)})`
            );
          }

          const buffer = await fsys.readFile(filePath, "buffer");

          if (buffer.length > MAX_FILE_READ_BYTES) {
            throw new Error(
              `PDF file too large: ${formatByteSize(buffer.length)} (max ${formatByteSize(MAX_FILE_READ_BYTES)})`
            );
          }

          const extracted = await extractPdfText(buffer);
          let extractedText = extracted?.text;
          if (extractedText) {
            // `truncateText` reserves the marker from the budget and never splits a surrogate pair.
            // The hand-rolled `slice + marker` this replaces was exactly what
            // `validate-no-inline-char-truncation` exists to catch (its marker is a newline-prefixed
            // string with a suffix, so the guard's closing-quote anchor never saw it).
            extractedText = truncateText(extractedText, MAX_RESULT_CONTENT_CHARS, {
              marker: "\n...[PDF text truncated for context limit]",
            });
          }
          if (extractedText) {
            const remainingTokens = getRemainingTokenBudget();
            // Char UNITS, not UTF-16 length: the estimator charges a CJK character a full token, so
            // comparing `String.length` against `tokens * 4` over-sent by 4x for non-ASCII content.
            const marker = "\n...[PDF text truncated: context budget limit reached]";
            const budget = charUnitsForTokens(remainingTokens) - estimateCharUnits(marker);
            if (budget <= 0) {
              // Same exhausted state as the text path. Throwing would also drop the document part
              // (the only thing an Anthropic-style provider reads here), so omit the extract instead
              // of returning a marker with no content.
              extractedText = undefined;
            } else if (budget < estimateCharUnits(extractedText)) {
              extractedText = extractedText.slice(0, charUnitsPrefixLength(extractedText, budget)) + marker;
            }
          }

          return {
            type: "pdf" as const,
            path: filePath,
            base64: coreEnv.base64Encode(buffer),
            size: buffer.length,
            ...(extractedText ? { extractedText } : {}),
            ...(extracted?.totalPages != null ? { pageCount: extracted.totalPages } : {}),
          };
        }

        // Handle text files.
        //
        // Streamed scan when the host can read a byte window: the file is read in pieces and only
        // the requested window is retained, so memory is bounded by the OUTPUT caps at any file
        // size — which is what demotes the byte ceiling below to a fallback rather than the primary
        // bound (and why an oversized file is no longer refused here). Only the head is handed to
        // `isBinaryContent`, as before.
        const startLine = offset ?? 1;
        const startIdx = startLine - 1;
        const effectiveLimit = limit ?? DEFAULT_LINE_LIMIT;

        let scanned: TextWindowResult;
        // (A host without a byte-window read falls through to the whole-file path below.)
        if (fsys.readFileRange) {
          const pieces = readTextPieces(fsys, filePath);
          // Probe the file's first `BINARY_PROBE_BYTES` BYTES, exactly as the whole-file path does:
          // where a piece happens to end must not decide how much of the head is inspected. A
          // line-aligned piece normally IS the whole first window (any window whose last newline is
          // late), but a window whose last newline sits early yields a short piece — and the bytes
          // just past it would otherwise go unexamined. The loop is bounded in practice: a window
          // with no newline at all yields a full chunk, and EOF ends it.
          const probed: string[] = [];
          let probePrefix = "";
          while (utf8ByteLength(probePrefix) < BINARY_PROBE_BYTES) {
            const next = await pieces.next();
            if (next.done) break;
            probed.push(next.value);
            probePrefix += next.value;
          }
          if (isBinaryContent(headProbeSample(probePrefix))) {
            throw new Error(`File appears to be binary: ${filePath}. Cannot read binary file content.`);
          }
          scanned = await scanTextWindow(withPrefix(probed, pieces), {
            offset: startLine,
            limit: effectiveLimit,
            maxLineChars: MAX_LINE_CHARS,
            maxWindowChars: MAX_RESULT_CONTENT_CHARS,
          });
        } else {
          // Fallback for a host that cannot stream. The whole file must be materialised, so this
          // byte ceiling is the only thing between a multi-GB file and an OOM.
          if (stat && stat.size > MAX_FILE_READ_BYTES) {
            throw new Error(
              `File too large to read: ${formatByteSize(stat.size)} (max ${formatByteSize(MAX_FILE_READ_BYTES)}). ` +
                `Read it in pieces instead — grep for the lines you need, or stream a slice with run_command ` +
                `(e.g. \`sed -n '1,200p' <path>\` or \`head\`).`
            );
          }

          let textContent: string | undefined;
          let rawBuffer: Uint8Array | undefined;
          try {
            rawBuffer = await fsys.readFile(filePath, "buffer");
          } catch {
            // A host that cannot return bytes degrades to a plain text read — there is then simply
            // no buffer to probe.
            textContent = await getFile(coreEnv, filePath);
          }

          const probeSource = rawBuffer ?? textContent;
          if (probeSource !== undefined && isBinaryContent(headProbeSample(probeSource))) {
            throw new Error(`File appears to be binary: ${filePath}. Cannot read binary file content.`);
          }

          const content = textContent ?? new TextDecoder("utf-8", { ignoreBOM: true }).decode(rawBuffer!);
          scanned = await scanTextWindow([content], {
            offset: startLine,
            limit: effectiveLimit,
            maxLineChars: MAX_LINE_CHARS,
            maxWindowChars: MAX_RESULT_CONTENT_CHARS,
          });
        }

        const totalLines = scanned.totalLines;

        // Validate offset. Needs the exact total, so it happens after the scan on both paths.
        if (startIdx >= totalLines && totalLines > 0) {
          throw new Error(`Offset ${startLine} is out of range for this file (${totalLines} lines)`);
        }

        const endIdx = Math.min(startIdx + effectiveLimit, totalLines);
        let selectedContent = scanned.content;
        let contentTruncated = scanned.truncatedByChars;
        // The scan stops the window AT the cap, so the notice is what tells the model there is more
        // — otherwise a cut window is indistinguishable from a short file.
        if (scanned.truncatedByChars) selectedContent += "\n...[content truncated for context limit]";

        // The static window cap is already applied by the scan; this is the per-turn context budget.
        const remainingTokens = getRemainingTokenBudget();
        const marker = "\n...[content truncated: context budget limit reached]";
        const budget = charUnitsForTokens(remainingTokens) - estimateCharUnits(marker);
        // `budget <= 0` is the same exhausted state as `remainingTokens <= 0`: the marker alone does
        // not fit, and slicing to it returned a result that was nothing but the truncation notice.
        if (remainingTokens <= 0 || budget <= 0) {
          throw new Error(
            `Context budget exhausted. Cannot read more files this turn. The file has ${totalLines} lines — try reading it in a subsequent turn or use offset/limit for a smaller range.`
          );
        }
        if (estimateCharUnits(selectedContent) > budget) {
          selectedContent = selectedContent.slice(0, charUnitsPrefixLength(selectedContent, budget)) + marker;
          contentTruncated = true;
        }

        const hasMore = endIdx < totalLines;
        const endLine = startIdx + Math.max(0, endIdx - startIdx);

        return {
          type: "text" as const,
          path: filePath,
          content: selectedContent,
          totalLines,
          startLine,
          endLine,
          truncated: contentTruncated || scanned.truncatedByLength || hasMore,
        };
      });

      return result;
    },
    toModelOutput: ({ output }) => formatReadFileToolResult(output as ReadFileOutput),
  });
};
