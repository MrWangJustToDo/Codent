/**
 * lsp_references — find all references to a symbol.
 */

import { BUILTIN_TOOL_NAMES } from "../../tools/catalog/tool-names.js";
import { formatLocation } from "../shared/format.js";
import { throwLspFailure } from "../shared/tool-output.js";

import {
  POSITION_PROPERTIES,
  normalizeLspPath,
  positionParams,
  resolvePosition,
  truncateHead,
  withResolved,
} from "./tool-shared.js";

import type { PositionInput } from "./tool-shared.js";
import type { ToolExecutionOptions } from "../../extension/types.js";
import type { LspManager } from "../lsp-manager.js";
import type { Location } from "vscode-languageserver-protocol";

export interface ReferencesToolDeps {
  manager: LspManager;
}

export function createReferencesTool(deps: ReferencesToolDeps) {
  return {
    name: BUILTIN_TOOL_NAMES.lspReferences,
    present: { category: "reads" as const },
    description:
      "Find all references to a symbol at a position (1-indexed line/character, or a query symbol name). Returns a list of file locations.",
    inputSchema: {
      type: "object",
      properties: {
        ...POSITION_PROPERTIES,
        includeDeclaration: { type: "boolean", description: "Include the declaration in results (default: true)." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    execute: async (input: unknown, options: ToolExecutionOptions) => {
      const params = positionParams<PositionInput & { includeDeclaration?: boolean }>(input);
      const filePath = normalizeLspPath(params.path) ?? "";

      const pos = await resolvePosition(deps.manager, filePath, params, { signal: options?.abortSignal });
      if (pos.error) throw new Error(pos.error);
      const { line, character, resolvedFrom } = pos;

      const client = await deps.manager.getClientForFile(filePath).catch(() => null);
      if (!client) {
        return { text: deps.manager.getUnavailableReason(filePath), count: 0 };
      }

      const uri = deps.manager.getFileUri(filePath);
      const position = { line: line - 1, character: character - 1 };

      try {
        const locations = await client.connection.sendRequest<Location[] | null>(
          "textDocument/references",
          {
            textDocument: { uri },
            position,
            context: { includeDeclaration: params.includeDeclaration ?? true },
          },
          { signal: options?.abortSignal }
        );

        if (!locations || locations.length === 0) {
          return { text: withResolved(resolvedFrom, "No references found."), count: 0 };
        }

        const rootDir = deps.manager.resolvePath(".");
        const formatted = locations.map((l) => formatLocation(l, rootDir));
        const output = formatted.join("\n");

        const trunc = truncateHead(output);
        let resultText = `${locations.length} reference(s) found:\n\n${trunc.content}`;
        if (trunc.truncated) {
          resultText += `\n\n[Output truncated: showing ${trunc.outputLines} of ${trunc.totalLines} references]`;
        }
        return { text: withResolved(resolvedFrom, resultText), count: locations.length };
      } catch (err) {
        throwLspFailure("LSP references request failed", err, options?.abortSignal);
      }
    },
  };
}
