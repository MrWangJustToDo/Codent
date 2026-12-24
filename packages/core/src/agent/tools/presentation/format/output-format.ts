import {
  isSyntheticCancelOutput,
  syntheticCancelMessage,
  TOOL_CANCELLED_MESSAGE,
} from "../../../../runtime-types/abort.js";
import { reportedRunTokens } from "../../../../runtime-types/token-usage.js";
import { formatExtensionDeniedOutput, isExtensionDeniedOutput } from "../../../../runtime-types/tool-denial.js";
import { isBareToolErrorResult } from "../../../../runtime-types/tool-error.js";
import { interruptedToolMessage, isInterruptedToolOutput } from "../../../../runtime-types/tool-truncation.js";
import { formatByteSize } from "../../../../utils/byte-size.js";
import { truncateText } from "../../../../utils/text-truncation.js";
import { formatDeleteFileOutput } from "../../builtin/fs/delete-file-tool.js";
import { BUILTIN_TOOL_NAMES } from "../../catalog/tool-names.js";
import { isToolOutputCacheHint } from "../../shared/cache/tool-output-cache.js";
import { grepMatchRows, grepOutputDisplayMode, parseGrepCount, sumGrepCounts } from "../../shared/grep-matches.js";
import { getBuiltinToolPresentation } from "../builtin.js";

import { effectivePageTotal } from "./effective-total.js";
import { splitStreamingLines } from "./lines.js";

import type { TaskOutput } from "../../../subagent/task-tool.js";
import type { ReadFileOutput } from "../../builtin/fs/read-file-tool.js";
import type { AskUserOutput } from "../../builtin/interaction/ask-user-tool.js";
import type {
  EditFileOutput,
  GetCommandOutput,
  GlobOutput,
  GrepOutput,
  KillCommandOutput,
  ListFileOutput,
  RunCommandOutput,
  TodoOutput,
  WriteFileOutput,
} from "../../shared/schemas.js";
import type { ToolPresentationResolver } from "../types.js";

// ============================================================================
// Helpers
// ============================================================================

/** Strip LLM-directed cache hint lines from tool output for user display. */
function stripCacheHintLines(lines: string[]): string[] {
  return lines.filter((line) => !isToolOutputCacheHint(line));
}

// ============================================================================
// Formatters
// ============================================================================

function formatListFileOutput(output: ListFileOutput): string {
  const { entries, totalEntries } = output;
  if (!entries || entries.length === 0) {
    // "Empty" and "past the end of a paginated listing" are different facts: `offset: 500` on a
    // 20-entry directory must not read as an empty directory. The total is known here.
    if (totalEntries > 0) {
      return `No entries on this page (${totalEntries} total; offset ${output.offset} is past the end)`;
    }
    return output.offset > 0 ? `No entries on this page (offset ${output.offset})` : "Empty directory";
  }

  const maxShow = 5;
  const shown = entries.slice(0, maxShow);
  const lines = shown.map((e) => {
    const icon = e.type === "directory" ? "/" : "";
    return `  ${e.name}${icon}`;
  });

  // Report the TOTAL, not the size of this page: a page of 20 out of 100 entries rendered
  // "20 entries … and 15 more", which is both a wrong total and an undercount of what remains.
  // `totalEntries` is absent on old persisted parts, where the page size is the best answer.
  // `Math.max`: a legacy/inconsistent part whose total is smaller than the page must still show every
  // row it returned (and the "... more" line) rather than under-reporting a lie.
  const total = effectivePageTotal(totalEntries, output.offset, entries.length);
  const remaining = total - (output.offset ?? 0) - shown.length;
  if (remaining > 0) {
    lines.push(`  ... and ${remaining} more`);
  }

  return `${total} entries:\n${lines.join("\n")}`;
}

/** Max width for individual output lines before truncation. */
const MAX_LINE_WIDTH = 400;

function truncateLine(line: string, maxWidth: number = MAX_LINE_WIDTH): string {
  // Defense: strip any leftover CR before measuring / rendering in Ink.
  const cleaned = line.replace(/\r/g, "");
  return truncateText(cleaned, maxWidth);
}

function formatRunCommandOutput(output: RunCommandOutput): string {
  if (output.runInBackground && output.jobId) {
    const status = output.status ?? "running";
    // A settled background job (restored after its session ended) names why it stopped; a running one
    // has no reason to print and must keep the plain "still going" line.
    const reason = status === "running" ? "" : (output.stderr?.trim().split("\n")[0] ?? "");
    return `Background job ${output.jobId} (${status}): ${output.command}${reason ? ` — ${truncateLine(reason)}` : ""}`;
  }

  const { stdout, stderr, exitCode, success, cancelled, timedOut, timeoutMs } = output;
  const lines: string[] = [];

  // A deadline kill (`timedOut`) and a user cancel (`cancelled`) both carry a synthesized
  // `exitCode: -1` — the schema's "not finished" value, NOT a result — so neither prints an exit
  // code. A timeout instead NAMES its cause: the bare `Exit code: -1` is exactly the "reads like a
  // crash" the model-facing output avoids, and it would sit above the partial output the tool
  // deliberately kept (still rendered below).
  //
  // For a cancel, `formatToolOutput` already short-circuits the framework's synthetic payload
  // before a formatter is reached; this covers the OTHER cancel shape, where the tool's own catch
  // returns a full output with `cancelled: true` and `exitCode: -1`.
  if (timedOut) {
    lines.push(typeof timeoutMs === "number" ? `Command timed out after ${timeoutMs}ms` : "Command timed out");
  } else if (cancelled) {
    // The reason deliberately does NOT ride in `stderr` (that field is the program's own output),
    // so the body states it here; the row summary alone is easy to miss once output is expanded.
    lines.push(TOOL_CANCELLED_MESSAGE);
  } else if (!success) {
    lines.push(`Exit code: ${exitCode}`);
  }

  if (stderr && stderr.trim()) {
    const stderrLines = stripCacheHintLines(splitStreamingLines(stderr.trim()));
    const tail = stderrLines.slice(-3);
    if (stderrLines.length > 3) {
      lines.push(`stderr: ... (${stderrLines.length - 3} more lines)`);
    }
    lines.push(...tail.map((line) => `stderr: ${truncateLine(line)}`));
  }

  if (stdout && stdout.trim()) {
    const stdoutLines = stripCacheHintLines(splitStreamingLines(stdout.trim()));
    const tail = stdoutLines.slice(-3);
    if (stdoutLines.length > 3) {
      lines.push(`... (${stdoutLines.length - 3} more lines)`);
    }
    lines.push(...tail.map((i) => truncateLine(i)));
  }

  if (lines.length === 0) {
    if (cancelled) return TOOL_CANCELLED_MESSAGE;
    return success ? "Command completed successfully" : `Command failed (exit ${exitCode})`;
  }

  return lines.join("\n");
}

function formatGetCommandOutput(output: GetCommandOutput): string {
  const lines = [`job ${output.jobId}: ${output.status}`];
  if (output.exitCode != null) lines.push(`exit ${output.exitCode}`);
  if (output.stderr?.trim()) {
    const stderrLines = splitStreamingLines(output.stderr.trim()).slice(-3);
    lines.push(...stderrLines.map((line) => `stderr: ${truncateLine(line)}`));
  }
  if (output.stdout?.trim()) {
    const stdoutLines = splitStreamingLines(output.stdout.trim()).slice(-3);
    lines.push(...stdoutLines.map((line) => truncateLine(line)));
  } else if (!output.stderr?.trim()) {
    lines.push(output.running ? "(no new output)" : "(no output)");
  }
  return lines.join("\n");
}

function formatKillCommandOutput(output: KillCommandOutput): string {
  return output.killed
    ? `Killed job ${output.jobId} (${output.status})`
    : `Job ${output.jobId} not running (${output.status})`;
}

function formatReadFileOutput(output: ReadFileOutput): string {
  // A cancelled read has no lines to report; "Read path (lines 1-0 of 0)" would be a fabricated
  // result. Same rule as the glob/grep formatters, with the generic marker as the trigger.
  if (output.cancelled === true) return TOOL_CANCELLED_MESSAGE;
  // Derive a summary from structured fields instead of the removed `message`.
  if (output.type === "text") {
    return `Read ${output.path} (lines ${output.startLine}-${output.endLine} of ${output.totalLines})`;
  }
  if (output.type === "directory") {
    return `Listed ${output.path} (${output.entries.length}/${output.totalEntries} entries)`;
  }
  if (output.type === "image") {
    return `Image: ${output.path} (${formatByteSize(output.size)})`;
  }
  if (output.type === "pdf") {
    return `PDF: ${output.path} (${formatByteSize(output.size)})`;
  }
  return "";
}

function formatWriteFileOutput(output: WriteFileOutput): string {
  return output.created ? `Created file: ${output.path}` : `Overwrote file: ${output.path}`;
}

function formatEditFileOutput(output: EditFileOutput): string {
  return `Edited ${output.path} (${output.replacements} replacement${output.replacements !== 1 ? "s" : ""})`;
}

function formatGlobOutput(output: GlobOutput): string {
  const { files } = output;
  // A search the run stopped renders as cancelled, whatever it had printed. "No files found" would
  // be a claim the search never earned — it was stopped mid-scan. Only the marker-only shape is
  // replaced (the same line `isSyntheticCancelOutput` draws): a search that did return files still
  // renders them rather than hiding output the user watched arrive.
  if (output.cancelled === true && (!files || files.length === 0)) return TOOL_CANCELLED_MESSAGE;
  // An empty page WITH a body is a notice, not an empty result: the brace-limit rejection returns
  // `files: []` plus the reason in `content`, and "No files found" would claim the search ran.
  const notice = typeof output.content === "string" ? output.content.trim() : "";
  if ((!files || files.length === 0) && notice) return notice;
  if (!files || files.length === 0) {
    // An empty page past the end is not "nothing matched". `totalKnown` is set exactly when the search
    // saw every result, so the claim is provable rather than a guess at the page size.
    if (output.totalKnown !== undefined && output.totalKnown > 0) {
      return `No files on this page (${output.totalKnown} total; offset ${output.offset} is past the end)`;
    }
    return "No files found";
  }

  const total = effectivePageTotal(output.totalKnown, output.offset, files.length);
  const maxShow = 5;
  const shown = files.slice(0, maxShow);
  const lines = shown.map((file) => `  ${file}`);

  const remaining = total - (output.offset ?? 0) - shown.length;
  if (remaining > 0) {
    lines.push(`  ... and ${remaining} more`);
  }

  return `${total} files found:\n${lines.join("\n")}`;
}

function formatGrepOutput(output: GrepOutput): string {
  // Context rows surround a hit; they are not hits (see `grep-matches.ts`, the one rule).
  const hits = grepMatchRows(output.matches ?? []);
  // See {@link formatGlobOutput}: a cancelled search reports a cancel, and only when it has nothing
  // to show — a stopped `grep` certainly is not a `grep` that found nothing.
  if (output.cancelled === true && hits.length === 0) return TOOL_CANCELLED_MESSAGE;
  const mode = grepOutputDisplayMode(output.outputMode, hits);
  if (hits.length === 0) {
    // A body with a notice (e.g. the quote-pattern hint) is the result; saying "No matches found"
    // hides the same reason the model was given and makes its next retry look unexplained.
    const notice = typeof output.content === "string" ? output.content.trim() : "";
    if (notice) return notice;
    // Same distinction as glob: `totalKnown` makes "past the end of a page" provable. Its unit is
    // files for files/count modes and matches for content mode.
    if (output.totalKnown !== undefined && output.totalKnown > 0) {
      const noun = mode === "content" ? "matches" : "files";
      return `No ${noun} on this page (${output.totalKnown} total; offset ${output.offset} is past the end)`;
    }
    return mode === "files" ? "No files found" : "No matches found";
  }

  const total = effectivePageTotal(output.totalKnown, output.offset, hits.length);
  const maxShow = 5;
  const shown = hits.slice(0, maxShow);
  const lines = shown.map((match) => {
    if (mode === "files") return `  ${match.file}`;
    if (mode === "count") return `  ${match.file}: ${parseGrepCount(match.content) ?? 0}`;
    const line = Number.isFinite(match.lineNumber) && match.lineNumber > 0 ? match.lineNumber : "?";
    return `  ${match.file}:${line}`;
  });

  const remaining = total - (output.offset ?? 0) - shown.length;
  if (remaining > 0) {
    lines.push(`  ... and ${remaining} more ${mode === "content" ? "matches" : "files"}`);
  }

  if (mode === "files") return `${total} file${total !== 1 ? "s" : ""}:\n${lines.join("\n")}`;
  if (mode === "count") {
    const pageMatches = sumGrepCounts(hits);
    const totalMatches = output.totalMatches !== undefined ? Math.max(output.totalMatches, pageMatches) : undefined;
    const header =
      totalMatches !== undefined
        ? `${totalMatches} match${totalMatches !== 1 ? "es" : ""} in ${total} file${total !== 1 ? "s" : ""}`
        : `${pageMatches} match${pageMatches !== 1 ? "es" : ""} on this page in ${hits.length} file${hits.length !== 1 ? "s" : ""}`;
    return `${header}:\n${lines.join("\n")}`;
  }
  return `${total} matches:\n${lines.join("\n")}`;
}

function formatTodoOutput(output: TodoOutput): string {
  const { stats, source } = output;
  // `stats` is required by the schema, but this formatter is also reachable from host code that
  // renders a stored part. A framework/extension shape without it must not throw inside a render.
  if (!stats) return source === "plan" ? "Updated plan todos" : "Updated todos";
  const tag = source === "plan" ? " (plan)" : "";
  return `Updated ${stats.total} todos${tag}: ${stats.completed} completed, ${stats.inProgress} in progress, ${stats.pending} pending`;
}

export function formatAskUserOutput(output: AskUserOutput): string {
  const { answer, hasOptions, multiSelect, selected, draft, cancelled } = output;
  // A cancelled question is a terminal ANSWER ("the user declined"), not an empty result: returning
  // "" left the row showing just the question label, indistinguishable from one still awaiting an
  // answer.
  if (cancelled) return "Question cancelled";
  if (!answer && !(selected && selected.length > 0)) return "";

  const lines: string[] = [];
  // Multi-select: echo the picked options as an explicit list (one per line) so
  // it's clear these are option choices rather than an ambiguous comma-joined
  // string — option text may itself contain commas.
  if (multiSelect && selected && selected.length > 0) {
    lines.push(`Selected ${selected.length} item${selected.length !== 1 ? "s" : ""}:`);
    for (const item of selected) {
      lines.push(`  - ${truncateLine(item)}`);
    }
    if (draft) {
      lines.push(`  - ${truncateLine(draft)} (custom answer)`);
    }
    return lines.join("\n");
  }
  // A multi-select question answered ONLY with free text has no picked options. It must not be
  // labelled "Selected:" — that reads as a choice the user never made.
  if (multiSelect && (!selected || selected.length === 0)) {
    lines.push(`Answer: ${truncateLine(draft ?? answer ?? "")}`);
    return lines.join("\n");
  }
  // Single-select / no options: label distinguishes a picked option from a
  // free-form typed answer, mirroring how the question itself is shown in the
  // tool header.
  lines.push(hasOptions ? `Selected: ${truncateLine(answer ?? "")}` : `Answer: ${truncateLine(answer ?? "")}`);
  return lines.join("\n");
}

function formatTaskOutput(output: TaskOutput): string {
  // A background start handle is not a result: it carries no summary and every scored field is zero,
  // so the ordinary path below would render the empty string — a row that looks like an empty,
  // finished task. The settle handler overwrites this same part with the real output when the child
  // ends, so "running" (or "queued", before a concurrency slot admits it) is the honest interim.
  if (output.status === "running") {
    return output.subagentId ? `[running in background: ${output.subagentId}]` : "[queued in background]";
  }
  const { summary, iterations, truncated, reachedLimit, incomplete, aborted, usage, cachedOutputPath } = output;
  const lines: string[] = [];
  const statusParts: string[] = [];

  if (typeof iterations === "number") statusParts.push(`${iterations} iteration${iterations !== 1 ? "s" : ""}`);
  // Billed prompt + output — `usage.totalTokens` omits the cached prompt, which for a
  // subagent is nearly the whole thing (one real run: 1.95k reported against 2.70M sent).
  if (usage) {
    // `billedInputTokens` was added after this output shape shipped, so a task result read
    // back from an older session does not carry it (49 such outputs exist in this workspace's
    // sessions). Read the cached counters then — the same convention-aware sum the tracker
    // uses — rather than defaulting to 0, which rendered `[1 iteration, 300 tokens]` for a
    // 27k-token run: not the prompt, but at least the part of it the data still holds.
    statusParts.push(`${reportedRunTokens(usage, usage.billedInputTokens)} tokens`);
  }
  // Disk cache preview (large summary) vs length truncation (maxOutputLength) are different.
  if (cachedOutputPath) statusParts.push("cached");
  else if (truncated) statusParts.push("truncated");
  if (aborted) statusParts.push("cancelled");
  if (reachedLimit) statusParts.push("limit reached");
  if (incomplete && !reachedLimit && !aborted) statusParts.push("stalled");
  if (!summary) return aborted ? "[cancelled]" : "";
  if (statusParts.length > 0) lines.push(`[${statusParts.join(", ")}]`);

  const summaryLines = stripCacheHintLines(splitStreamingLines(summary.trim()));
  const maxSummaryLines = 10;
  const shown = summaryLines.length <= maxSummaryLines ? summaryLines : summaryLines.slice(0, maxSummaryLines);
  lines.push(...shown.map((i) => truncateLine(i)));
  if (summaryLines.length > maxSummaryLines) {
    lines.push(`... (${summaryLines.length - maxSummaryLines} more lines)`);
  }

  return lines.join("\n");
}

/** Format tool output for display based on tool name. */
export function formatToolOutput(
  output: unknown,
  toolName?: string,
  resolvePresentation: ToolPresentationResolver = getBuiltinToolPresentation
): string {
  if (output === undefined || output === null) return "";

  // The framework's abort fallback (`cancelInFlightToolCalls` / `cancelIncompleteToolCalls`)
  // settles a tool that never produced a result with a SHARED synthetic payload —
  // `{ success: false, error, cancelled: true }` — regardless of which tool it was. It is not any
  // tool's output schema: `run_command` has no `exitCode` in it (so this rendered the literal
  // `Exit code: undefined` on the first frame after a cancel, until the tool's own catch replaced
  // the part one message later with `-1`), `todo` has no `stats` (its formatter threw), and
  // `edit_file` has no `path` (so it rendered "Edited undefined"). Reading it here, before
  // dispatching on tool name, is what makes a cancelled row render as cancelled for EVERY tool
  // instead of each formatter having to defend against a shape it can never legitimately receive.
  //
  // Only the SYNTHETIC one is short-circuited. A tool that caught its own abort returns a full
  // output with `cancelled: true` and whatever it had produced — that is a real result, and its
  // formatter renders it (minus the exit code the tool synthesizes).
  if (isSyntheticCancelOutput(output)) return syntheticCancelMessage(output);

  // An extension's refusal (`tool:before:*` → `event.skip`) is the same class of shape: a shared
  // marker that is no tool's schema. Without this short-circuit every formatter read fields that
  // cannot be there (`todo` threw on `stats.total`, `run_command` printed `Exit code: undefined`).
  if (isExtensionDeniedOutput(output)) return formatExtensionDeniedOutput(output);

  // A call whose arguments never arrived is the third shared marker: no tool's schema, and the
  // notice is the whole body. It is deliberately before `isBareToolErrorResult` (which would return
  // an empty body) and before the per-tool dispatch (`todo` has no `stats` to read).
  if (isInterruptedToolOutput(output)) return interruptedToolMessage(output);

  // A tool that THREW settles as `{ error: string }`, which is not any tool's output schema.
  // Every formatter below reads its own fields, so without this the commonest failure
  // (`write_file` on an existing path) rendered "Overwrote file: undefined" and `todo` threw a
  // TypeError inside a host render. The model-facing projection has always short-circuited the
  // same shape; this is the UI-side counterpart. Empty is deliberate: the row's error header
  // already carries the message, and a fabricated body is worse than none.
  if (isBareToolErrorResult(output)) return "";

  if (toolName) {
    const uiRenderer = resolvePresentation(toolName)?.text;
    if (uiRenderer) {
      // A renderer is arbitrary host/extension code over a stored output. One throw used to take
      // the whole render down; the row's fallback is an empty body, which is what a descriptor stub
      // returns anyway.
      let rendered: unknown;
      try {
        rendered = uiRenderer(output);
      } catch {
        rendered = undefined;
      }
      // "" is a real answer ("no body"); a host-side descriptor is a stub whose `text` returns
      // undefined, and rendering raw JSON for it would defeat the tool's own decision not to
      // render a body. The owning process ships `display.text` with the part when it can render.
      return typeof rendered === "string" ? rendered : "";
    }
  }

  // Name-keyed built-in formatters are for core's own implementations; hosts gate shadowing
  // extensions by implementation identity before calling this (app `isBuiltinTool`, ACP
  // `formattedResultText`) because a foreign output shape has no built-in fields.
  if (toolName && typeof output === "object") {
    const out = output as Record<string, unknown>;

    switch (toolName) {
      case BUILTIN_TOOL_NAMES.listFile:
        return formatListFileOutput(out as ListFileOutput);
      case BUILTIN_TOOL_NAMES.runCommand:
        return formatRunCommandOutput(out as RunCommandOutput);
      case BUILTIN_TOOL_NAMES.getCommandOutput:
        return formatGetCommandOutput(out as GetCommandOutput);
      case BUILTIN_TOOL_NAMES.killCommand:
        return formatKillCommandOutput(out as KillCommandOutput);
      case BUILTIN_TOOL_NAMES.readFile:
        return formatReadFileOutput(out as ReadFileOutput);
      case BUILTIN_TOOL_NAMES.writeFile:
        return formatWriteFileOutput(out as WriteFileOutput);
      case BUILTIN_TOOL_NAMES.editFile:
        return formatEditFileOutput(out as EditFileOutput);
      case BUILTIN_TOOL_NAMES.deleteFile:
        return formatDeleteFileOutput(out);
      case BUILTIN_TOOL_NAMES.glob:
        return formatGlobOutput(out as GlobOutput);
      case BUILTIN_TOOL_NAMES.grep:
        return formatGrepOutput(out as GrepOutput);
      case BUILTIN_TOOL_NAMES.todo:
        return formatTodoOutput(out as TodoOutput);
      case BUILTIN_TOOL_NAMES.task:
        return formatTaskOutput(out as TaskOutput);
      case BUILTIN_TOOL_NAMES.createPlan:
      case BUILTIN_TOOL_NAMES.updatePlan:
        // A REJECTED plan is the model's actionable failure and must stay visible; only a
        // successful plan body is redundant with the PlanReadyBanner preview.
        if (out.ok === false) {
          return typeof out.error === "string"
            ? out.error
            : typeof out.message === "string"
              ? out.message
              : "Plan rejected";
        }
        // Plan body is reviewed via PlanReadyBanner markdown preview — no tool output dump.
        return "";
      case BUILTIN_TOOL_NAMES.completePlan: {
        return typeof out.message === "string" ? out.message : "Plan complete";
      }
      case BUILTIN_TOOL_NAMES.websearch: {
        const results = Array.isArray(out.results) ? out.results : [];
        const query = typeof out.query === "string" ? out.query : "";
        // See {@link formatGlobOutput}: a stopped search is not a search that found nothing, and
        // only the marker-only shape is replaced (results already returned still render).
        if (out.cancelled === true && results.length === 0) return TOOL_CANCELLED_MESSAGE;
        if (results.length === 0) return query ? `No results for ${query}` : "No results";
        const lines = results.slice(0, 5).map((r) => {
          const row = r as { title?: string; url?: string };
          return `- ${row.title ?? "result"}${row.url ? ` (${row.url})` : ""}`;
        });
        return [`Search: ${query}`, ...lines].join("\n");
      }
      case BUILTIN_TOOL_NAMES.webfetch: {
        const url = typeof out.url === "string" ? out.url : "";
        const content = typeof out.content === "string" ? out.content : "";
        // A fetch the run stopped returns `cancelled: true` with whatever body it had read. Report
        // the cancel instead of a bare URL when there is no body to show; a partial body still
        // renders, because the user watched it arrive.
        if (out.cancelled === true && !content) return TOOL_CANCELLED_MESSAGE;
        const preview = truncateText(content, 400);
        return url ? `${url}\n${preview}` : preview;
      }
      case BUILTIN_TOOL_NAMES.askUser:
        // Assert the tool's own output type, not a hand-written subset: the subset omitted
        // `cancelled`, so widening the schema (or making a field required) would not fail here.
        return formatAskUserOutput(out as AskUserOutput);
      default:
        // No generic fallback to output.message (removed in phase 2).
        // An unknown tool with no `present.text` renders nothing here. `toModelOutput` is NOT a
        // substitute: it only shapes the model wire, so declaring it alone still leaves this UI
        // body empty. Declare `present.text` at the definition site (the removed `toUI` channel
        // is gone).
        return "";
    }
  }

  const str = typeof output === "string" ? output : JSON.stringify(output, null, 2);
  return truncateText(str, 200);
}
