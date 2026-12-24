import { resolveCoreEnv } from "../../env";
import { mergeAbortSignals } from "../../runtime-types/abort.js";
import { isRecord } from "../../utils/is-record.js";
import { BUILTIN_EXTENSION_ORDER } from "../dispatch-order.js";
import { BUILTIN_EXTENSION_IDS } from "../extension/builtin-ids.js";
import { BUILTIN_TOOL_NAMES } from "../tools/catalog/tool-names.js";
import { isProjectedModelContent } from "../tools/runtime/projected-model-content.js";

import { IMAGE_QUALITIES, IMAGE_SIZES, MAX_IMAGE_COUNT, requestImage } from "./openai-image.js";
import { prepareOutputPaths, readReferenceImages, saveGeneratedImages } from "./workspace-images.js";

import type { CoreEnv } from "../../env";
import type { ExtensionAPI } from "../extension/types.js";

export const IMAGE_GENERATION_EXTENSION_ID = BUILTIN_EXTENSION_IDS.imageGeneration;

/** One result text for the transcript and the model wire. */
function formatImageGenerationResult(result: unknown): string {
  const files = isRecord(result) && Array.isArray(result.files) ? result.files : [];
  const error = isRecord(result) && typeof result.error === "string" ? result.error : undefined;
  const paths = files.map((file) => (isRecord(file) && typeof file.path === "string" ? file.path : "?"));
  const saved = files.length ? `Saved ${files.length} image(s): ${paths.join(", ")}` : "No images saved";
  return error ? `${saved}. ${error}` : saved;
}

/** Create the native, independently configured image generation tool. */
export function createImageGenerationExtension(config: {
  blocked(env: CoreEnv): string | undefined;
  readEndpoint(
    env: CoreEnv
  ): Promise<{ endpoint?: { model: string; baseURL: string; apiKey: string }; reason?: string }>;
}): ExtensionAPI {
  let incarnation: AbortController | undefined;
  return {
    id: IMAGE_GENERATION_EXTENSION_ID,
    name: "Image Generation",
    version: "1.0.0",
    description: "Generate PNG images with a workspace image endpoint.",
    order: BUILTIN_EXTENSION_ORDER,
    async activate(ctx) {
      const lease = new AbortController();
      incarnation = lease;
      const modeReason = config.blocked(ctx.coreEnv);
      if (modeReason) return { inactive: modeReason };
      const selected = await config.readEndpoint(ctx.coreEnv);
      lease.signal.throwIfAborted();
      const currentModeReason = config.blocked(ctx.coreEnv);
      if (currentModeReason) return { inactive: currentModeReason };
      if (!selected.endpoint) return { inactive: selected.reason ?? "No image endpoint selected." };
      const inputSchema = ctx.z.object({
        prompt: ctx.z.string().trim().min(1).max(16000),
        outputPath: ctx.z
          .string()
          .min(1)
          .max(512)
          .optional()
          .describe("Workspace-relative PNG path; never overwrites a file"),
        size: ctx.z.enum(IMAGE_SIZES).optional(),
        quality: ctx.z.enum(IMAGE_QUALITIES).optional(),
        count: ctx.z.number().int().min(1).max(MAX_IMAGE_COUNT).default(1),
        referenceImages: ctx.z.array(ctx.z.string().min(1).max(512)).max(4).default([]),
      });
      ctx.registerTool({
        name: BUILTIN_TOOL_NAMES.generateImage,
        present: {
          category: "edits",
          handlesErrors: true,
          text: formatImageGenerationResult,
        },
        toModelOutput: ({ output }) => {
          if (isProjectedModelContent(output)) return output;
          return [{ type: "text" as const, content: formatImageGenerationResult(output) }];
        },
        description:
          "Generate PNG images from text or workspace reference images with the selected endpoint. Returns file paths and dimensions, not image bytes.",
        needsApproval: true,
        timeoutMs: 180_000,
        inputSchema,
        async execute(raw, options) {
          const { prompt, count, size, quality, outputPath, referenceImages } = inputSchema.parse(raw);
          const env = options.coreEnv ?? resolveCoreEnv(ctx.coreEnv);
          const signal = mergeAbortSignals(options.deadlineSignal, options.abortSignal, lease.signal);
          signal?.throwIfAborted();
          const unavailable = config.blocked(env);
          if (unavailable) return { success: false, error: unavailable };
          const paths = await prepareOutputPaths(env, outputPath, count);
          const images = await readReferenceImages(env, referenceImages, signal);
          // After local checks, reread once so the request uses one current endpoint snapshot.
          const { endpoint, reason } = await config.readEndpoint(env);
          const blocked = config.blocked(env);
          if (!endpoint || blocked)
            return { success: false, error: blocked ?? reason ?? "Image generation is unavailable." };
          const result = await requestImage(env, endpoint, {
            prompt: images.length ? [{ type: "text", content: prompt }, ...images] : prompt,
            count,
            size,
            quality,
            signal,
            threadId: ctx.sessionId ?? ctx.agentId,
          });
          return { model: endpoint.model, ...(await saveGeneratedImages(env, paths, result.images, signal)) };
        },
      });
    },
    deactivate() {
      incarnation?.abort();
      incarnation = undefined;
    },
  };
}
