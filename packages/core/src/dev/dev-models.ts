/**
 * Internal validation exports — model adapter & provider modules.
 * Aggregated by `dev.ts`; not part of the public API.
 */

export { resolveModelConfigFromProvider } from "../provider/resolve-from-provider.js";
export { createTextAdapter } from "../models/adapter/adapter-factory.js";
export { ResponsesTextAdapter } from "../models/adapter/responses-text-adapter.js";
export {
  isKnownOpenAIGaComputerUseModel,
  isUnsupportedNativeToolTypeError,
  prepareComputerTools,
  supportsNativeResponsesComputerUse,
} from "../models/adapter/computer-tools.js";
export { liftToolMediaForChatCompletions } from "../models/adapter/lift-tool-media-for-chat-completions.js";
export {
  buildReasoningContentFromThinking,
  extractReasoningContentFromStreamChunk,
  shouldEchoReasoningContent,
} from "../models/adapter/reasoning-echo.js";
export { runSideTextQuery } from "../models/adapter/side-text-query.js";
export { extractJsonDocument, renderSchemaContract } from "../models/adapter/schema-prompt.js";
export { maxTokensOption } from "../models/max-tokens-option.js";
export { SIDE_QUERY_MIN_OUTPUT_TOKENS, applySideQueryOutputFloor } from "../models/side-query-budget.js";
export { flushUsageHistory, sharedUsageHistory } from "../agent/usage/usage-history-service.js";
export {
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
  ANTHROPIC_CACHE_BREAKPOINT_CAP,
  EPHEMERAL_CACHE_CONTROL,
  applyAnthropicLatestUserCacheBreakpoint,
  applyAnthropicToolCacheBreakpoint,
  buildAnthropicCachedSystemPrompts,
  resolvePromptCacheKey,
  shouldApplyAnthropicCacheBreakpoints,
  shouldApplyOpenAIPromptCacheKey,
  sortToolsByName,
  splitSystemPromptAtDynamicBoundary,
} from "../models/cache/prompt-cache.js";
export { ReasoningContentCache } from "../models/cache/reasoning-content-cache.js";
export { resolveReasoningContentForAssistant } from "../models/adapter/resolve-reasoning-content.js";
export { readSelectedImageEndpoint, setImageGenerationManuallyDisabled } from "../models/config/image-models-config.js";
export { modelsConfigFileKey } from "../models/config/update-models-config.js";
export { workspaceIdentityKey } from "../utils/env-identity.js";
export { requestImage } from "../agent/image-generation/openai-image.js";
export { createImageGenerationExtension } from "../agent/image-generation/extension.js";

export { isImageModelsConfigBlock } from "../models/config/image-endpoint.js";
export {
  GLOBAL_CONFIG_SECTIONS,
  GLOBAL_CONFIG_SECTION_IDS,
  globalConfigDocumentKey,
} from "../models/config/global-config-sections.js";
export { searchConfigSchema } from "../models/config/search-config-schema.js";
