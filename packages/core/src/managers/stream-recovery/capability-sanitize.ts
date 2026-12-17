import { getPlanModeToolExcludeSet } from "../../agent/plan/plan-tools.js";
import {
  chatMessagesHaveMultimodal,
  isMultimodalUnsupportedError,
  unsupportedMultimodalPartTypes,
} from "../../models/adapter/capability-message-utils.js";
import { hasPortableComputerUseTool, isUnsupportedNativeToolTypeError } from "../../models/adapter/computer-tools.js";
import { errorMessage } from "../../utils/errors.js";
import { MULTIMODAL_PART_TYPES, type MultimodalPartType } from "../../utils/multimodal-part-types.js";

import type { ManagedAgent } from "../managed-agent.js";
import type { ModelMessage, UIMessage } from "@tanstack/ai";

/** Every multimodal part type — the drop set of a post-rejection retry. */
const ALL_MULTIMODAL_PART_TYPES: ReadonlySet<MultimodalPartType> = new Set(MULTIMODAL_PART_TYPES);

/**
 * Arm the per-run capability strip from the model's declared capabilities.
 *
 * This does NOT edit the messages handed to the engine. `compaction` rebuilds every
 * wire call from `channel.getMessages()` and discards the incoming `config.messages`,
 * so a strip applied there reaches the first call only and is silently overwritten on
 * every later one. The drop set is stored on the run and applied by the
 * `wire-recovery` middleware, which runs after that projection.
 *
 * @returns true when a strip was armed (the model lacks at least one modality).
 */
export function armCapabilityStrip(managed: ManagedAgent, messages?: Array<UIMessage | ModelMessage>): boolean {
  const declared = unsupportedMultimodalPartTypes(managed.usage ?? null);
  // Never NARROW an already-widened set. `tryCapabilitySanitizeRetry` drops every multimodal type
  // after a rejection, and a reactive compact that follows re-arms this function; replacing the set
  // with the declared capabilities put the media back on the retry, while the one-shot flag
  // (`multimodalStripAttempted`) refused to widen it again. The union keeps the retry possible.
  const existing = managed.run.getWireDropPartTypes?.();
  const drop = new Set(declared);
  if (existing) for (const type of existing) drop.add(type);
  if (drop.size === 0) {
    managed.run.setWireDropPartTypes(null);
    return false;
  }

  managed.run.setWireDropPartTypes(drop);
  // Only when this run's messages actually carry a droppable part. The drop set is armed on
  // every run (it must be, for every wire build), so an unconditional line here logged once
  // per model iteration for the whole run — 532 times in one real 2.3 MB session log, ~24%
  // of its lines, all identical. When a message carries no multimodal part the strip is a
  // no-op, and saying so on every iteration is noise that buries the lines that matter.
  if (!messages || chatMessagesHaveMultimodal(messages, drop)) {
    managed.emitDiagnostic(
      "capability",
      `Stripping unsupported multimodal parts for model capabilities: ${[...drop].join(", ")}`,
      { level: "warn" }
    );
  }
  return true;
}

/** Whether a portable computer-use tool is actually part of the current wire tool set. */
function hasWireComputerUseTool(managed: ManagedAgent): boolean {
  const tools = managed.tools ?? {};
  const facts = managed.getPolicyFacts?.();
  if (!facts) return hasPortableComputerUseTool(Object.values(tools));
  if (facts.profile === "internal") return hasPortableComputerUseTool(Object.values(tools));

  const excluded = new Set(facts.unavailableTools ?? []);
  if (facts.toolAvailability?.restrictsMutations) {
    const resolvePresentation =
      typeof managed.getToolPresentation === "function"
        ? (name: string) => managed.getToolPresentation!(name)
        : undefined;
    for (const name of getPlanModeToolExcludeSet(tools, resolvePresentation)) {
      excluded.add(name);
    }
  }
  for (const [name, tool] of Object.entries(tools)) {
    if (excluded.has(name)) continue;
    if (hasPortableComputerUseTool([tool])) return true;
  }
  return false;
}

/**
 * One-shot fallback from the native Responses computer tool to the portable function tool.
 *
 * Some OpenAI-compatible Responses endpoints (and older OpenAI models) reject any hosted tool
 * type with `400 unsupported_tool_type`. The native tool is a wire-only transformation, so the
 * retry simply strips the marker and rebuilds the runner with the function schema.
 */
export function tryNativeComputerUseFallbackRetry(managed: ManagedAgent, error: unknown): boolean {
  // Structural hosts / validation doubles may predate the native-tool capability surface.
  if (typeof managed.canUseNativeComputerUse !== "function" || !managed.canUseNativeComputerUse()) return false;
  if (typeof managed.markNativeComputerUseUnsupported !== "function") return false;
  if (!hasWireComputerUseTool(managed)) return false;
  if (!isUnsupportedNativeToolTypeError(error)) return false;

  managed.markNativeComputerUseUnsupported();
  managed.invalidateRunner?.();
  managed.emitDiagnostic?.(
    "capability",
    "Native computer tool rejected by this model/endpoint — retrying with function-tool schema",
    { level: "warn", error: errorMessage(error) }
  );
  managed.setError?.("");
  return true;
}

/**
 * One-shot widened strip after a multimodal schema/API rejection: drop **every**
 * multimodal part type, not just the ones the capability probe predicted.
 *
 * Returns true when a retry is warranted (the run's drop set was widened);
 * otherwise false. The UI history is untouched — the widened set is wire-only.
 */
export function tryCapabilitySanitizeRetry(
  managed: ManagedAgent,
  error: unknown,
  multimodalStripAttempted: boolean
): boolean {
  if (multimodalStripAttempted) return false;
  if (!isMultimodalUnsupportedError(error)) return false;

  managed.run.setWireDropPartTypes(new Set(ALL_MULTIMODAL_PART_TYPES));
  managed.emitDiagnostic(
    "capability",
    "Retrying without multimodal parts after capability/schema API error (UI history unchanged)",
    { level: "warn" }
  );
  managed.setError("");
  return true;
}
