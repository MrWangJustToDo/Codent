import type { ModelMessage } from "@tanstack/ai";

/** Responses native calls carry this SDK metadata on the call or its owning message. */
export function nativeComputerCallIds(messages: ModelMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    const stored = message.metadata?.tanstack?.toolCallMetadata;
    for (const call of message.toolCalls ?? []) {
      const metadata = call.metadata ?? (stored && typeof stored === "object" ? stored[call.id] : undefined);
      if (metadata?.["openaiUserTool"] === "computer") ids.add(call.id);
    }
  }
  return ids;
}
