/**
 * Extension model access: the host half of `ctx.llm`.
 *
 * The extension API exposes a small, provider-free surface (`ExtensionLlm`); everything that makes a
 * completion *safe* lives here — the session's connection, the catalog check, usage attribution and
 * the per-run budget. Keeping it host-side is what lets an extension say "complete this" without
 * ever seeing a base URL, a key, or a tracker.
 */

import { ExtensionLlmError } from "../agent/extension/extension-llm-error.js";
import { createTextAdapter } from "../models/adapter/adapter-factory.js";
import { runSideTextQuery } from "../models/adapter/side-text-query.js";
import { DEFAULT_BASE_URLS, trimBaseURL } from "../models/config/model-connection.js";
import {
  modelInfoOverrideFor,
  resolveModelInfoFromModelsDev,
  supportsComputerUseForModel,
} from "../models/config/models-config.js";
import { abortError, mergeAbortSignals } from "../runtime-types/abort.js";
import { errorMessage } from "../utils/errors.js";

import type { UsageTracker } from "./telemetry/usage-tracker.js";
import type { ExtensionLlmRequest, ExtensionLlmResult } from "../agent/extension/context-access.js";
import type { TextAdapterConfig } from "../models/adapter/adapter-factory.js";
import type { ResolveModelConfigInput } from "../models/config/model-connection.js";
import type { LoadedModelEntry } from "../models/config/models-config.js";
import type { ModelInfo, ModelStyle } from "../models/types.js";
import type { Epoch } from "../runtime-types/epoch.js";

export { ExtensionLlmError, type ExtensionLlmErrorCode } from "../agent/extension/extension-llm-error.js";

/** Default output-token cap when the caller does not set one. */
export const DEFAULT_EXTENSION_MAX_OUTPUT_TOKENS = 4096;
/** Default completions allowed per user turn (keyed by `currentRunId`, not the abort controller). */
export const DEFAULT_EXTENSION_CALLS_PER_RUN = 20;

/** What the completion path needs from the agent. Structural so this module stays free of the class. */
export interface ExtensionCompletionHost {
  readonly usage: UsageTracker;
  /** Telemetry sink: the completion's own rows are `session:diagnostic` (area `extension`). */
  emitDiagnostic?(
    area: "extension",
    message: string,
    options?: {
      level?: "debug" | "info" | "warn";
      data?: Record<string, unknown>;
      error?: string;
      runId?: string | null;
    }
  ): void;
  /** Publishes the side query's own facts (`side-query:mode` / `side-query:error`). */
  emitSideQuery?(
    type: "side-query:mode" | "side-query:error",
    payload: Record<string, unknown>,
    options?: { runId?: string | null }
  ): void;
  /** Capture the run identity before the first await so async rows cannot inherit a later run. */
  getCurrentRunId?(): string | null | undefined;
  resolveTextAdapter?: () => TextAdapterConfig | null | Promise<TextAdapterConfig | null>;
  /** The session's current connection, used to decide whether a catalog model is reachable. */
  getExtensionConnection(): { style?: ModelStyle; baseURL?: string; apiKey?: string };
  /** The model catalog this runtime was created with, when a host read one. */
  getExtensionCatalog(): readonly LoadedModelEntry[] | undefined;
  /** Host-supplied MODEL_* metadata fallback for a direct connection. */
  resolveEnvModelInfo?: (model: string, style: ModelStyle) => ResolveModelConfigInput["modelInfo"];
  /** The active run's signal (undefined when idle). */
  getExtensionSignal(): AbortSignal | undefined;
  /**
   * Capture the session/run epoch for a call that will outlive the turn that started it. Usage and
   * diagnostics must not land in the session a `/new` or `/resume` switched to mid-completion.
   */
  captureEpoch?(): Epoch;
  /**
   * Count one call against the current run's budget; throws {@link ExtensionLlmError} when spent.
   *
   * Returns the run the slot was charged to (null when there is no run: an idle command is bounded
   * by the output cap instead), so a refund can be tied to the same run.
   */
  consumeExtensionBudget(extensionId: string, runId?: string | null): string | null;
  /**
   * Give one slot back after an attempt that was neither billed nor completed (a transport failure
   * before the provider answered). Without it, transient 502s exhaust the run's budget and the real
   * work never runs.
   *
   * The token is the value `consumeExtensionBudget` returned: a completion can outlive its turn, and
   * refunding the CURRENT run's counter with an old failure's slot gave the new turn an extra call.
   */
  refundExtensionBudget?(runToken: string | null): void;
  /** The effective model id the session is running. */
  getExtensionModel(): string | undefined;
  /** Per-agent output-token cap (a ceiling, not a default), when the host configured one. */
  getExtensionMaxOutputTokens?(): number | undefined;
  /**
   * Build an adapter for a catalog model. Defaults to the shared factory; injectable so a host can
   * wrap the connection (and so the validator can exercise selection without a network).
   */
  createExtensionAdapter?(input: {
    style: ModelStyle;
    model: string;
    baseURL: string;
    apiKey?: string;
  }): TextAdapterConfig;
}

/**
 * Resolve the adapter for a request.
 *
 * The default is the session's own adapter (one code path, already cached by the agent). A named
 * model is only accepted when the runtime's catalog offers it **on the session's connection**: an
 * extension may pick a cheaper model, but it can never point at another provider or key — that is the
 * difference between "choose a model" and "smuggle a credential".
 */
async function resolveAdapter(
  host: ExtensionCompletionHost,
  requestedModel: string | undefined
): Promise<TextAdapterConfig> {
  const sessionModel = host.getExtensionModel();

  if (!requestedModel || requestedModel === sessionModel) {
    return withTypedAdapterError(async () => (await host.resolveTextAdapter?.()) ?? null);
  }

  const entries = host.getExtensionCatalog();
  if (!entries || entries.length === 0) {
    throw new ExtensionLlmError(
      "unknown-model",
      `Cannot select model "${requestedModel}": this runtime has no model catalog to validate it against.`
    );
  }

  const connection = host.getExtensionConnection();
  const connectionBase = connection.baseURL ?? (connection.style ? DEFAULT_BASE_URLS[connection.style] : undefined);
  // EVERY entry offering the model, then the one on the session's connection. `find` alone made the
  // result depend on catalog order: a model listed by two entries was rejected whenever the first one
  // belonged to another provider, even though the session could run it.
  const candidates = entries.filter((entry) => entry.models.includes(requestedModel));
  if (candidates.length === 0) {
    throw new ExtensionLlmError(
      "unknown-model",
      `Model "${requestedModel}" is not offered by this session's catalog. Available: ${entries
        .flatMap((candidate) => candidate.models)
        .join(", ")}`
    );
  }
  const build = host.createExtensionAdapter ?? defaultCreateAdapter;
  const matches = candidates.filter(
    (candidate) =>
      connection.style !== undefined &&
      candidate.style === connection.style &&
      trimBaseURL(candidate.baseURL) === trimBaseURL(connectionBase ?? "") &&
      // A catalog entry may carry its own key (another account on the same endpoint). Using it would
      // break "one credential set": prefer the session's key, and treat an entry that names a
      // different one as a different connection.
      (!candidate.apiKey || !connection.apiKey || candidate.apiKey === connection.apiKey)
  );
  const entry = matches[0];
  if (!entry) {
    throw new ExtensionLlmError(
      "unknown-model",
      `Model "${requestedModel}" is only offered on a different connection than this session's; an extension may only use the session's own connection.`
    );
  }

  // Capability metadata (structured output, reasoning, pricing) is per model, not per connection: a
  // named model built without it silently loses the structured-output gate and is priced at the
  // session model's rate in one surface and its own in the other.
  const modelInfo = await resolveModelInfoFromModelsDev(
    requestedModel,
    entry.style,
    supportsComputerUseForModel(entry, requestedModel),
    modelInfoOverrideFor(entry, requestedModel),
    entry.type === "direct" ? host.resolveEnvModelInfo?.(requestedModel, entry.style) : undefined
  ).catch(() => undefined);

  return build({
    style: entry.style,
    model: requestedModel,
    baseURL: entry.baseURL,
    ...((entry.apiKey ?? connection.apiKey) ? { apiKey: entry.apiKey ?? connection.apiKey } : {}),
    ...(modelInfo ? { modelInfo } : {}),
  });
}

/** Build the default adapter for a catalog model (the shared factory, with model metadata). */
function defaultCreateAdapter(input: {
  style: ModelStyle;
  model: string;
  baseURL: string;
  apiKey?: string;
  modelInfo?: ModelInfo;
}): TextAdapterConfig {
  return createTextAdapter({
    style: input.style,
    model: input.model,
    baseURL: input.baseURL,
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    ...(input.modelInfo ? { modelInfo: input.modelInfo } : {}),
  });
}

/**
 * Adapter resolution throws plain `Error`s for a missing connection ("no modelStyle configured",
 * "requires an API key"). An extension branches on `code`, so those become the typed no-adapter case.
 */
async function withTypedAdapterError(
  resolve: () => Promise<TextAdapterConfig | null | undefined>
): Promise<TextAdapterConfig> {
  let adapter: TextAdapterConfig | null | undefined;
  try {
    adapter = await resolve();
  } catch (error) {
    throw new ExtensionLlmError(
      "no-adapter",
      `This session has no usable model connection for an extension completion: ${errorMessage(error)}`
    );
  }
  if (!adapter) {
    throw new ExtensionLlmError(
      "no-adapter",
      "This session has no model connection to run an extension completion on."
    );
  }
  return adapter;
}

/** The reason a signal aborted, as a throwable (a bare `AbortSignal.reason` may be anything). */
function abortReason(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  return abortError(reason === undefined ? "The extension completion was aborted." : String(reason));
}

function normalizeMessages(request: ExtensionLlmRequest): Array<{ role: "user" | "assistant"; content: string }> {
  if (request.messages && request.messages.length > 0) {
    return request.messages.map((message) => {
      if (message.role !== "user" && message.role !== "assistant") {
        throw new ExtensionLlmError("bad-request", `Unsupported message role "${String(message.role)}".`);
      }
      return { role: message.role, content: String(message.content ?? "") };
    });
  }
  const prompt = request.prompt ?? "";
  if (!prompt.trim()) {
    throw new ExtensionLlmError("bad-request", "A completion requires `messages` or a non-empty `prompt`.");
  }
  return [{ role: "user", content: prompt }];
}

/**
 * Run one extension completion and attribute it.
 *
 * Usage is recorded here, not by the caller: the tracker is in hand, so there is no signature through
 * which a caller could forget it. A failure that already reported usage is still recorded before the
 * error propagates.
 */
export async function completeExtensionQuery(
  host: ExtensionCompletionHost,
  extensionId: string,
  request: ExtensionLlmRequest
): Promise<ExtensionLlmResult> {
  const messages = normalizeMessages(request);
  // Capture BEFORE the first await: a completion can outlive its turn (and its session), and a
  // `/new` or `/resume` that lands during adapter resolution must not receive its usage.
  const epoch = host.captureEpoch?.();
  const runId = host.getCurrentRunId?.() ?? null;
  // Capture signal + caps BEFORE the first await too: a run that starts/finishes during adapter
  // resolution must not attach a different run's cancellation signal or output cap to this call.
  const signal = mergeAbortSignals(request.signal, host.getExtensionSignal());
  const cap = host.getExtensionMaxOutputTokens?.() ?? DEFAULT_EXTENSION_MAX_OUTPUT_TOKENS;
  const maxOutputTokens = Math.min(request.maxOutputTokens ?? cap, cap);
  const stillCurrent = (): boolean => !epoch || epoch.isCurrent();
  // A signal that is already aborted must not start a request at all: the run may have been cancelled
  // between the handler deciding to call and the call landing, and the adapter would otherwise issue
  // (and bill) a request nobody wants. Checked BEFORE consuming the budget — charging a slot for a
  // request that is never issued exhausts a run's allowance across repeated cancels.
  if (signal?.aborted) throw abortReason(signal);
  const adapter = await resolveAdapter(host, request.model?.trim() || undefined);
  if (signal?.aborted) throw abortReason(signal);

  // Charge the STARTING run (null when idle), not whichever run is live after adapter resolution.
  const budgetRun = host.consumeExtensionBudget(extensionId, runId);

  try {
    const result = await runSideTextQuery(adapter, {
      ...(request.system ? { systemPrompt: request.system } : {}),
      // Keep the single-prompt shape for the common case (it is what the port's callers and the
      // text-mode contract rendering are written against); a multi-message conversation goes through
      // `messages`.
      ...(request.messages && request.messages.length > 0 ? { messages } : { userPrompt: messages[0]!.content }),
      ...(request.schema ? { schema: request.schema } : {}),
      maxOutputTokens,
      ...(signal ? { abortSignal: signal } : {}),
      purpose: `extension:${extensionId}`,
      onEvent: (event) => {
        if (!stillCurrent()) return;
        const { type, ...payload } = event;
        host.emitSideQuery?.(type, payload, { runId });
      },
    });

    // Price the model that ran, not the session's: a named catalog model can differ in rate, and the
    // usage-history row already uses this adapter's pricing — one call must not have two costs.
    if ("usage" in result && result.usage && stillCurrent()) {
      host.usage.addTotal(result.usage, adapter.pricing ?? undefined);
    }
    if (stillCurrent()) {
      host.emitDiagnostic?.("extension", `LLM completion (${extensionId})`, {
        level: "debug",
        data: {
          model: request.model?.trim() || host.getExtensionModel(),
          maxOutputTokens,
          ...("usage" in result && result.usage ? { usage: result.usage } : {}),
        },
        runId,
      });
    }

    return "data" in result ? { data: result.data } : { text: result.text };
  } catch (error) {
    // A structured call can fail AFTER the provider billed it (validation, missing completion event).
    // The port attaches that usage to the thrown error so it can still be attributed; without this, a
    // failing extension call would be the one LLM call a session never pays for.
    const billed = (error as { usage?: Parameters<UsageTracker["addTotal"]>[0] }).usage;
    if (billed && stillCurrent()) {
      host.usage.addTotal(billed, adapter.pricing ?? undefined);
      host.emitDiagnostic?.("extension", `LLM completion failed after billing (${extensionId})`, {
        level: "warn",
        data: { model: request.model?.trim() || host.getExtensionModel(), usage: billed },
        runId,
      });
    } else if (!billed && stillCurrent()) {
      // Nothing was billed, so the slot goes back: a burst of transient failures must not spend the
      // run's allowance. The run token keeps a stale completion from refunding the NEW run's budget.
      host.refundExtensionBudget?.(budgetRun);
    }
    throw error;
  }
}
