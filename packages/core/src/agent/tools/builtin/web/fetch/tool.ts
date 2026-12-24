/**
 * WebFetch Tool - Fetches web content and converts to various formats.
 *
 * This tool fetches content from URLs and can:
 * - Return raw HTML
 * - Convert HTML to Markdown (default)
 * - Extract plain text from HTML
 * - Handle images by returning base64 data
 *
 * Based on OpenCode's webfetch implementation.
 */

import { z } from "zod";

import { isAbortError } from "../../../../../runtime-types/abort.js";
import { buildDataUrl, parseDataUrl } from "../../../../../utils/data-url.js";
import { assertPublicHttpUrl } from "../../../../../utils/public-url.js";
import { mediaPartTypeForMime } from "../../../../media/types.js";
import { BUILTIN_TOOL_NAMES } from "../../../catalog/tool-names.js";
import { defineServerTool, isProjectedModelContent } from "../../../runtime/define-tool.js";
import { createTimeoutAbort } from "../../../shared/abort-timeout.js";
import { maybeCacheOutput } from "../../../shared/cache/tool-output-cache.js";
import { admitImageForInline } from "../../../shared/image-admission.js";
import { OUTPUT_LIMITS } from "../../../shared/output-limits.js";
import { extractPdfText } from "../../../shared/pdf.js";
import { toolOutputBaseSchema } from "../../../shared/schemas.js";
import { remainingVisionTokenBudget } from "../../../shared/token-budget.js";
import { withDuration } from "../../../shared/tool-result.js";

import { readBodyBounded } from "./bounded-body.js";
import { convertHTMLToMarkdown, extractHtmlTitle, extractTextFromHTML } from "./html.js";
import { decodeBytes } from "./text-decoding.js";

import type { UsageTracker } from "../../../../../runtime-types/hosts.js";
import type { AgentToolContext } from "../../../runtime/tool-context.js";

// ============================================================================
// Constants
// ============================================================================

const MAX_RESPONSE_SIZE = 5 * 1024 * 1024; // 5MB (the network cap; distinct from the content cap)
const MAX_CONTENT_CHARS = OUTPUT_LIMITS.MAX_RESULT_CONTENT_CHARS;
const DEFAULT_TIMEOUT = 30; // 30 seconds
const MAX_TIMEOUT = 120; // 2 minutes

/**
 * Build Accept header based on requested format
 */
function buildAcceptHeader(format: string): string {
  switch (format) {
    case "markdown":
      return "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1";
    case "text":
      return "text/plain;q=1.0, text/markdown;q=0.9, text/html;q=0.8, */*;q=0.1";
    case "html":
      return "text/html;q=1.0, application/xhtml+xml;q=0.9, text/plain;q=0.8, text/markdown;q=0.7, */*;q=0.1";
    default:
      return "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8";
  }
}

// ============================================================================
// Output Schema
// ============================================================================

export const webfetchOutputSchema = z.object({
  /** The URL that was fetched */
  url: z.string().describe("The URL that was fetched"),
  /** The URL actually fetched after redirects */
  finalUrl: z.string().describe("The final URL after following redirects (equals url when no redirect happened)"),
  /** Document title when the content was HTML */
  title: z.string().describe("The page's <title> when the content was HTML, otherwise empty"),
  /** Content type of the response */
  contentType: z.string().describe("The Content-Type header of the response"),
  /** The fetched content in the requested format */
  content: z.string().describe("The fetched content in the requested format"),
  /** Length of the content in characters */
  contentLength: z.number().describe("Length of the content in characters"),
  /** Whether the content is an image (base64 encoded) */
  isImage: z.boolean().describe("Whether the content is an image"),
  /** Whether the content was truncated due to size limits */
  truncated: z.boolean().describe("Whether content was truncated due to size limits"),
  /** Present when the USER aborted the run mid-fetch; see `runCommandOutputSchema.cancelled`. */
  cancelled: z.boolean().optional().describe("True when the user aborted the run while this fetch was in flight."),
  /** Execution duration in milliseconds */
  durationMs: z.number().describe("Execution duration in milliseconds"),
  ...toolOutputBaseSchema.shape,
});

// ============================================================================
// Tool Factory
// ============================================================================

const MAX_REDIRECTS = 5;

interface RedirectFollowResult {
  response: Response;
  finalUrl: string;
}

/** Best-effort release of an unread response body (error and retry branches). */
async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // A cancel failure must never mask the HTTP/validation error the caller is about to raise.
  }
}

/** Follow redirects one hop at a time, validating every target before it is requested. */
async function fetchWithValidatedRedirects(
  envFetch: (input: string, init?: RequestInit) => Promise<Response>,
  startUrl: string,
  init: RequestInit
): Promise<RedirectFollowResult> {
  let current = startUrl;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const response = await envFetch(current, { ...init, redirect: "manual" });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) return { response, finalUrl: current };
      // Release the redirect body before the next hop (best-effort; a body-less 3xx is normal).
      await cancelResponseBody(response);
      // Resolve relative to the URL that produced it, then validate BEFORE requesting it.
      current = assertPublicHttpUrl(new URL(location, current).toString()).toString();
      continue;
    }

    // A host that ignores `redirect: "manual"` still follows: validate where it landed. The
    // request has already happened on such a host, so this only withholds the body.
    if (response.url && response.url !== current) {
      try {
        assertPublicHttpUrl(response.url);
      } catch (error) {
        await cancelResponseBody(response);
        throw error;
      }
    }
    return { response, finalUrl: response.url || current };
  }
  throw new Error(`Too many redirects (limit: ${MAX_REDIRECTS})`);
}

/**
 * Creates a webfetch tool for fetching web content.
 *
 * Unlike the simpler fetch-url tool which uses curl, this tool:
 * - Uses native fetch API
 * - Converts HTML to Markdown by default
 * - Handles images by returning base64 data
 * - Has better content type handling
 *
 * @example
 * ```typescript
 * const webfetchTool = createWebfetchTool();
 * ```
 */
export const createWebfetchTool = ({ context, usage }: { context?: AgentToolContext; usage?: UsageTracker } = {}) => {
  return defineServerTool({
    name: BUILTIN_TOOL_NAMES.webfetch,
    present: { category: "searches" },
    description: `Fetches content from a URL and returns it in the specified format.

Use this tool when you need to:
- Read documentation from the web
- Fetch API responses
- Download and analyze web page content
- Get content from GitHub, Stack Overflow, or other web resources

Features:
- Converts HTML to Markdown by default (cleaner for reading)
- Returns the page title and the final URL after redirects
- Extracts text from PDFs
- Handles images by returning base64-encoded data
- Honors the page's declared charset (non-UTF-8 pages decode correctly)
- Follows redirects automatically
- Has a 5MB size limit

Usage notes:
- The URL must start with http:// or https://
- Format options: "markdown" (default), "text", or "html"
- Timeout defaults to 30 seconds, max 120 seconds
- For large pages, content may be truncated`,

    inputSchema: z.object({
      url: z.string().describe("The URL to fetch content from. Must start with http:// or https://"),
      format: z
        .enum(["text", "markdown", "html"])
        .default("markdown")
        .describe("The format to return content in. Defaults to markdown."),
      timeout: z
        .number()
        .int({ message: "timeout: must be an integer (seconds)" })
        .min(1, { message: "timeout: must be >= 1 second" })
        .max(MAX_TIMEOUT, { message: "timeout: must be <= 120 seconds" })
        .optional()
        .describe(`Timeout in seconds (1-${MAX_TIMEOUT}). Defaults to ${DEFAULT_TIMEOUT}.`),
    }),

    outputSchema: webfetchOutputSchema,

    execute: async ({ url, format, timeout }, { abortSignal, toolCallId, coreEnv }) => {
      return withDuration(async () => {
        // Scheme + SSRF guard. `webfetch` is model-driven and approval-free, so a URL chosen by
        // prompt-injected page content must not reach the loopback interface, a private network,
        // or a cloud metadata endpoint (see utils/public-url.ts for exactly what is refused).
        const requestUrl = assertPublicHttpUrl(url).toString();

        const timeoutMs = Math.min((timeout ?? DEFAULT_TIMEOUT) * 1000, MAX_TIMEOUT * 1000);

        // Timeout + run-abort linked through the shared helper (one deadline implementation).
        // The reason matters: a bare `abort()` makes `fetch` reject with the platform
        // `AbortError`, which `isAbortError` accepts by `name` alone — so a 30s timeout was
        // reported to the model as `[Fetch cancelled by user.]`.
        const { controller, cleanup: cleanupAbort } = createTimeoutAbort({ timeoutMs, signal: abortSignal });

        const hasParentAgent = context?.parentId;

        try {
          if (!hasParentAgent) {
            context?.addPendingAbortController(controller);
          }

          const headers = {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
            Accept: buildAcceptHeader(format ?? "markdown"),
            "Accept-Language": "en-US,en;q=0.9",
          };

          const envFetch = coreEnv.fetch;

          // Manual redirects: `fetch(..., { redirect: "follow" })` requests the private target
          // before `response.url` can be checked, so the guard would only withhold the body while
          // still issuing the request. Each hop is validated before it is requested.
          let { response, finalUrl } = await fetchWithValidatedRedirects(envFetch, requestUrl, {
            signal: controller.signal,
            headers,
          });

          // Retry with honest UA if blocked by Cloudflare bot detection
          if (response.status === 403 && response.headers.get("cf-mitigated") === "challenge") {
            // The first response's body is not consumed; release it before issuing the retry.
            await cancelResponseBody(response);
            ({ response, finalUrl } = await fetchWithValidatedRedirects(envFetch, finalUrl, {
              signal: controller.signal,
              headers: { ...headers, "User-Agent": "codent-webfetch" },
            }));
          }

          if (!response.ok) {
            await cancelResponseBody(response);
            throw new Error(`HTTP ${response.status}: ${response.statusText}`);
          }

          // `content-length` is a cheap EARLY reject, not a real bound — it is the WIRE
          // (compressed) length, so it misses a gzip/deflate bomb, a chunked body (no header),
          // and a header that lies.
          const contentLengthHeader = response.headers.get("content-length");
          if (contentLengthHeader && parseInt(contentLengthHeader) > MAX_RESPONSE_SIZE) {
            await cancelResponseBody(response);
            throw new Error(`Response too large: ${contentLengthHeader} bytes (limit: ${MAX_RESPONSE_SIZE})`);
          }

          // The real bound: stream the body and stop the moment it exceeds the limit, instead of
          // materialising it first (see readBodyBounded).
          let bytes: Uint8Array;
          try {
            bytes = await readBodyBounded(response, MAX_RESPONSE_SIZE);
          } catch (error) {
            await cancelResponseBody(response);
            throw error;
          }

          const contentType = response.headers.get("content-type") || "text/plain";
          const mime = contentType.split(";")[0]?.trim().toLowerCase() || "text/plain";

          // Handle images — one vocabulary for "is this an image payload" (`mediaPartTypeForMime`),
          // which excludes `image/svg+xml`: providers do not render it, so it keeps the text path.
          const isImage = mediaPartTypeForMime(mime) === "image";
          if (isImage) {
            // The same admission rule `read_file` applies: a 5 MB wire ceiling says nothing about
            // DECODING cost, and a page (possibly prompt-injected) is as untrusted a source as a
            // file. Rejected → answer in TEXT, because an image part is the unbounded thing.
            const admission = await admitImageForInline({
              data: bytes,
              remainingTokens: remainingVisionTokenBudget(usage),
              subject: "url",
              ...(coreEnv.resizeImage
                ? { resize: (image) => coreEnv.resizeImage!(image, { maxWidth: 1024, quality: 80 }) }
                : {}),
            });
            if (!admission.ok) {
              const note = `${admission.reason}\nImage URL: ${finalUrl}`;
              return {
                url,
                finalUrl,
                title: "",
                contentType,
                content: note,
                contentLength: note.length,
                isImage: false,
                truncated: false,
                cachedOutputPath: null,
              };
            }
            const inlineMime = admission.mimeType ?? mime;
            const base64Content = coreEnv.base64Encode(admission.data);
            return {
              url,
              finalUrl,
              title: "",
              contentType,
              content: buildDataUrl(inlineMime, base64Content),
              contentLength: base64Content.length,
              isImage: true,
              truncated: false,
              cachedOutputPath: null,
            };
          }

          // Decode honoring the declared charset (charset → BOM → <meta> → UTF-8).
          const rawContent = decodeBytes(bytes, { contentType });
          const htmlLike = mime === "text/html" || mime === "application/xhtml+xml" || contentType.includes("html");
          const title = htmlLike ? extractHtmlTitle(rawContent) : "";

          // Convert content based on requested format
          let content: string;
          if (mime === "application/pdf") {
            // A PDF's bytes have no text form without extraction — decoding them as UTF-8
            // yields mojibake. Use the shared unpdf extractor (same one read_file uses).
            const pdf = await extractPdfText(bytes);
            content = pdf ? pdf.text : `[PDF content could not be extracted (${bytes.byteLength} bytes).]`;
          } else {
            switch (format) {
              case "markdown":
                content = htmlLike ? convertHTMLToMarkdown(rawContent) : rawContent;
                break;

              case "text":
                content = htmlLike ? extractTextFromHTML(rawContent) : rawContent;
                break;

              case "html":
              default:
                content = rawContent;
                break;
            }
          }

          // Cache large content to disk instead of inline truncation
          const originalLength = content.length;
          let cachedOutputPath: string | null = null;
          let truncated = false;

          if (content.length > MAX_CONTENT_CHARS) {
            // The ceiling is enforced by the cache module, including when the spill fails — do not
            // re-bound here (see `maybeCacheOutput`'s `maxContentChars`).
            const cached = await maybeCacheOutput(coreEnv, content, `${toolCallId}-webfetch`, {
              maxContentChars: MAX_CONTENT_CHARS,
            });
            content = cached.content;
            cachedOutputPath = cached.cachedOutputPath;
            truncated = cached.truncated;
          }

          return {
            url,
            finalUrl,
            title,
            contentType,
            content,
            contentLength: originalLength,
            isImage: false,
            truncated,
            cachedOutputPath,
          };
        } catch (err) {
          // The user aborting is not a fetch failure. Uncaught, the abort surfaces as a throw
          // and TanStack settles the row as `output-error` — a red cross on something the user
          // stopped. Same contract as run_command: return normally with `cancelled: true`.
          if (!isAbortError(err, abortSignal)) throw err;
          return {
            url,
            finalUrl: url,
            title: "",
            contentType: "text/plain",
            content: "",
            contentLength: 0,
            isImage: false,
            truncated: false,
            cancelled: true,
            cachedOutputPath: null,
          };
        } finally {
          cleanupAbort();
          if (!hasParentAgent) {
            context?.removePendingAbortController(controller);
          }
        }
      });
    },
    // Only send url/finalUrl/title + content (or multimodal image parts) to the LLM —
    // contentType/contentLength/isImage/truncated/cachedOutputPath are UI metadata.
    toModelOutput({ output }: { toolCallId: string; input: unknown; output: z.infer<typeof webfetchOutputSchema> }) {
      if (isProjectedModelContent(output)) return output;
      // A cancelled fetch has no content; without this the model reads an empty successful
      // fetch of the URL. Same contract as the task tool's cancel notice.
      if (output.cancelled) {
        return [{ type: "text" as const, content: `[Fetch cancelled by user.] ${output.url}` }];
      }
      if (output.isImage) {
        const parsed = parseDataUrl(output.content);
        if (parsed && parsed.mimeType && parsed.base64) {
          return [
            { type: "text" as const, content: `Fetched image: ${output.finalUrl}` },
            {
              type: "image" as const,
              source: { type: "data" as const, value: parsed.base64, mimeType: parsed.mimeType },
            },
          ];
        }
        // Fallback: keep prior text behavior if content is not a data URL
        return [{ type: "text" as const, content: `Fetched image: ${output.finalUrl}\n\n${output.content}` }];
      }
      const header = output.title ? `Fetched ${output.finalUrl}\nTitle: ${output.title}` : `Fetched ${output.finalUrl}`;
      return [{ type: "text" as const, content: `${header}\n\n${output.content}` }];
    },
  });
};
