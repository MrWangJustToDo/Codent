import { z } from "zod";

import { BUILTIN_TOOL_NAMES } from "../../catalog/tool-names.js";
import { defineServerTool, isProjectedModelContent } from "../../runtime/define-tool.js";
import { OUTPUT_LIMITS, truncateToolOutput } from "../../shared/output-limits.js";
import { getCommandOutputSchema } from "../../shared/schemas.js";

import type { AgentToolContext } from "../../runtime/tool-context.js";
import type { GetCommandOutput } from "../../shared/schemas.js";

export const createGetCommandOutputTool = ({ context }: { context?: AgentToolContext } = {}) => {
  return defineServerTool({
    name: BUILTIN_TOOL_NAMES.getCommandOutput,
    present: {
      category: "commands",
      detailed: true,
    },
    description:
      "Read incremental stdout/stderr and status for a background job started with run_command(run_in_background=true). " +
      "Each call returns output since the previous poll for that jobId. " +
      // Polling is for intermediate output, not for waiting: the completion is pushed by
      // `background-middleware` and an idle session is woken for it. Saying only "each call
      // returns the delta" invited a model to sit here re-polling a job it would be told about.
      "Use it on demand; you do not need to poll to wait for the job to finish — its completion is pushed back to you. " +
      "A foreground sleep is just a poll loop that also keeps the turn live and defers that completion. " +
      "When the host provides a durable log, it is returned as cachedOutputPath — read it with read_file for output that already scrolled past.",
    inputSchema: z.object({
      jobId: z.string().describe("The jobId returned by a background run_command."),
    }),
    outputSchema: getCommandOutputSchema,
    needsApproval: false,
    lazy: true,
    execute: async ({ jobId }) => {
      const commands = context?.getCommandService();
      if (!commands) throw new Error("get_command_output requires an AgentToolContext");
      const result = await commands.poll(jobId);
      // Background output is unbounded between polls (256K/stream while running), and this result
      // rides the model wire on every poll. Foreground `run_command` already spills past the same
      // budget; the job's durable log (`cachedOutputPath`) is where the rest is read from, so keep
      // the TAIL of each stream here — the part a failure is reported at.
      const stdout = truncateToolOutput(result.stdout, OUTPUT_LIMITS.MAX_CONTENT_CHARS, true);
      const stderr = truncateToolOutput(result.stderr, OUTPUT_LIMITS.MAX_CONTENT_CHARS, true);
      // Built explicitly, not spread: `logPath` is the poll result's own field name and is NOT in
      // the output schema, so spreading published a key nothing declared (and the model wire had
      // two names for one path). `cachedOutputPath` is the schema's documented slot for "the full
      // output on disk — a cached result or a background job's log".
      return {
        jobId: result.jobId,
        status: result.status,
        stdout: stdout.text,
        stderr: stderr.text,
        exitCode: result.exitCode,
        running: result.running,
        cachedOutputPath: result.logPath,
        ...(result.stdoutTruncated ? { stdoutTruncated: true } : {}),
        ...(result.stderrTruncated ? { stderrTruncated: true } : {}),
      };
    },
    toModelOutput({ output }: { toolCallId: string; input: unknown; output: GetCommandOutput }) {
      if (isProjectedModelContent(output)) return output;
      const parts = [
        `jobId: ${output.jobId}`,
        `status: ${output.status}`,
        `running: ${output.running}`,
        `exitCode: ${output.exitCode ?? "n/a"}`,
      ];
      if (output.stderr?.trim()) parts.push(`stderr:\n${output.stderr}`);
      if (output.stdout?.trim()) parts.push(`stdout:\n${output.stdout}`);
      else if (!output.stderr?.trim()) parts.push("(no new output)");
      if (output.stdoutTruncated || output.stderrTruncated) {
        parts.push(
          output.cachedOutputPath
            ? "[Older unread output exceeded the in-memory cap and was dropped from this buffer — read cachedOutputPath for the full log.]"
            : "[Older unread output exceeded the in-memory cap and was dropped from this buffer — no durable log is available on this host, so only this retained tail can be recovered.]"
        );
      }
      if (output.cachedOutputPath) {
        parts.push(
          `log: ${output.cachedOutputPath} (full log — read_file; a missing "[exit ...]" footer means still running)`
        );
      }
      return [{ type: "text" as const, content: parts.join("\n") }];
    },
  });
};
