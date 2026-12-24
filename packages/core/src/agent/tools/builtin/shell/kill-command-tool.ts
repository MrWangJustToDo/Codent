import { z } from "zod";

import { BUILTIN_TOOL_NAMES } from "../../catalog/tool-names.js";
import { defineServerTool, isProjectedModelContent } from "../../runtime/define-tool.js";
import { killCommandOutputSchema } from "../../shared/schemas.js";

import type { AgentToolContext } from "../../runtime/tool-context.js";
import type { KillCommandOutput } from "../../shared/schemas.js";

export const createKillCommandTool = ({ context }: { context?: AgentToolContext } = {}) => {
  return defineServerTool({
    name: BUILTIN_TOOL_NAMES.killCommand,
    present: {
      category: "commands",
      detailed: true,
    },
    description: "Stop a background shell job started with run_command(run_in_background=true).",
    inputSchema: z.object({
      jobId: z.string().describe("The jobId returned by a background run_command."),
    }),
    outputSchema: killCommandOutputSchema,
    needsApproval: true,
    lazy: true,
    execute: async ({ jobId }) => {
      const commands = context?.getCommandService();
      if (!commands) throw new Error("kill_command requires an AgentToolContext");
      const result = await commands.kill(jobId);
      return {
        jobId,
        status: result.status,
        killed: result.killed,
        // The job's durable log. Killing stops the stream; it does not erase what the job produced, and
        // this is the same field the background `run_command` hands back for that file.
        cachedOutputPath: result.logPath ?? null,
      };
    },
    toModelOutput({ output }: { toolCallId: string; input: unknown; output: KillCommandOutput }) {
      if (isProjectedModelContent(output)) return output;
      return [
        {
          type: "text" as const,
          content: output.killed
            ? `Killed job ${output.jobId} (status: ${output.status}).`
            : `Job ${output.jobId} was not running (status: ${output.status}).`,
        },
      ];
    },
  });
};
