import { z } from "zod";

import { BUILTIN_TOOL_NAMES } from "../../catalog/tool-names.js";
import { defineServerTool, isProjectedModelContent } from "../../runtime/define-tool.js";
import { toolOutputBaseSchema } from "../../shared/schemas.js";
import { withDuration } from "../../shared/tool-result.js";

import { withFileMutationQueue } from "./edit/mutation-queue.js";

export const createDeleteFileTool = () => {
  return defineServerTool({
    name: BUILTIN_TOOL_NAMES.deleteFile,
    present: { category: "edits", text: formatDeleteFileOutput },
    description: "Deletes a file or directory. Deleting is destructive — use it only when the user intended it.",
    inputSchema: z.object({
      path: z.string().describe("The path to the file or directory to delete, relative to the project directory."),
    }),
    outputSchema: z.object({
      path: z.string().describe("The path of the file or directory that was deleted."),
      durationMs: z.number().describe("Execution duration in milliseconds."),
      ...toolOutputBaseSchema.shape,
    }),
    needsApproval: true,
    execute: async ({ path }, { coreEnv }) => {
      // Through the same per-path queue as `write_file` / `edit_file`: without it a delete racing an
      // edit on the same path could remove the file the edit had just re-created (or the edit could
      // resurrect the deleted one), because the two ran concurrently.
      return withFileMutationQueue(coreEnv, path, async () =>
        withDuration(async () => {
          await coreEnv.fs.remove(path);
          return { path };
        })
      );
    },
    toModelOutput({ output }: { toolCallId: string; input: unknown; output: { path: string } }) {
      if (isProjectedModelContent(output)) return output;
      return [{ type: "text" as const, content: formatDeleteFileOutput(output) }];
    },
  });
};

/** One line for both the transcript and the model wire. */
export function formatDeleteFileOutput(output: unknown): string {
  const path = (output as { path?: unknown } | null | undefined)?.path;
  return typeof path === "string" && path ? `Deleted ${path}` : "Deleted";
}
