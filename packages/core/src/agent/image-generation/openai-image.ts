import { generateImage } from "@tanstack/ai";

import { ExecutionError } from "../../env/types.js";
import { readBodyBounded } from "../tools/builtin/web/fetch/bounded-body.js";

import type { CoreEnv } from "../../env";
import type { MediaPromptFor } from "@tanstack/ai";
import type { OpenAIImageModel } from "@tanstack/ai-openai";

export const IMAGE_SIZES = ["auto", "1024x1024", "1536x1024", "1024x1536"] as const;
export const IMAGE_QUALITIES = ["auto", "low", "medium", "high"] as const;
export const MAX_IMAGE_BYTES = 12 * 1024 * 1024;
export const MAX_IMAGE_COUNT = 4;

/** Submit exactly one request through TanStack. Never pass provider error bodies or headers to the agent. */
export async function requestImage(
  env: CoreEnv,
  endpoint: { model: string; baseURL: string; apiKey: string },
  options: {
    prompt: MediaPromptFor<"image">;
    count: number;
    size?: (typeof IMAGE_SIZES)[number];
    quality?: (typeof IMAGE_QUALITIES)[number];
    threadId: string;
    signal?: AbortSignal;
  }
) {
  options.signal?.throwIfAborted();
  try {
    const { createOpenaiImage } = await import("@tanstack/ai-openai");
    options.signal?.throwIfAborted();
    // The pinned patch delegates custom-ID size validation to the configured gateway.
    // OpenAI's SDK requires a nonempty key; for keyless gateways none is sent over the wire.
    const adapter = createOpenaiImage(endpoint.model as OpenAIImageModel, endpoint.apiKey || "codent-keyless", {
      baseURL: endpoint.baseURL,
      allowUrlFetch: false,
      maxRetries: 0,
      organization: null,
      project: null,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        if (url.origin !== new URL(endpoint.baseURL).origin) throw new Error("Unexpected image endpoint origin");
        const headers = new Headers(input instanceof Request ? input.headers : undefined);
        new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
        // Drop SDK environment-derived headers; only send the selected endpoint credential.
        const filtered = new Headers({ accept: "application/json" });
        const contentType = headers.get("content-type");
        if (contentType) filtered.set("content-type", contentType);
        if (endpoint.apiKey) filtered.set("authorization", `Bearer ${endpoint.apiKey}`);
        const response = await env.fetch(input, { ...init, headers: filtered, redirect: "error" });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error("Image endpoint rejected the request");
        }
        const limit = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 * options.count + 128 * 1024;
        const bytes = await readBodyBounded(response, limit);
        return new Response(Uint8Array.from(bytes), {
          status: response.status,
          headers: { "content-type": response.headers.get("content-type") ?? "application/json" },
        });
      },
    });
    return await generateImage({
      adapter,
      prompt: options.prompt,
      numberOfImages: options.count,
      size: options.size,
      modelOptions: { output_format: "png", quality: options.quality },
      threadId: options.threadId,
      abortSignal: options.signal,
      debug: false,
    });
  } catch {
    options.signal?.throwIfAborted();
    throw new ExecutionError(
      "unknown",
      "Image generation failed. Check the selected endpoint and its supported inputs."
    );
  }
}
