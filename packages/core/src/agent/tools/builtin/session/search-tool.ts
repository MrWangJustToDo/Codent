/**
 * `session_search` — search this workspace's past conversations.
 *
 * The model's only other route to earlier sessions was to grep the raw files itself; the session
 * logs are one JSON object per line, so a grep hit identifies a session but is not readable. This
 * tool returns bounded, parsed matches from the session log — the complete conversation (compaction
 * only appends a summary, it never drops the messages) — and excludes the current session by
 * default because its content is already the live conversation. See `reader.ts`.
 */

import { z } from "zod";

import { isAbortError } from "../../../../runtime-types/abort.js";
import { truncateText } from "../../../../utils/text-truncation.js";
import { BUILTIN_TOOL_NAMES } from "../../catalog/tool-names.js";
import { defineServerTool, isProjectedModelContent } from "../../runtime/define-tool.js";
import { toolOutputBaseSchema } from "../../shared/schemas.js";
import { withDuration } from "../../shared/tool-result.js";

import { DEFAULT_SEARCH_ROLES, searchHistory } from "./reader.js";

import type { SearchHistoryResult } from "./reader.js";
import type { AgentToolContext } from "../../runtime/tool-context.js";

/** Default number of matches returned. */
const DEFAULT_LIMIT = 20;
/** Maximum matches a caller may request. */
const MAX_LIMIT = 50;

const sessionMatchSchema = z.object({
  sessionId: z.string().describe("Session the match came from."),
  role: z.string().optional().describe("Message role."),
  timestamp: z.number().optional().describe("Message time in epoch ms when known."),
  surface: z
    .enum(["current", "shadowed"])
    .describe(
      "Position relative to the session's latest compaction summary: `current` = still in that session's context; `shadowed` = compacted out of context (log only)."
    ),
  messageIndex: z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("0-based message index — pass to `session_read` to read the context."),
  snippet: z.string().describe("Text around the match."),
});

export const sessionSearchOutputSchema = z.object({
  query: z.string().describe("The query that was searched."),
  matches: z.array(sessionMatchSchema).describe("Matches, newest session first."),
  total: z.number().describe("Total matches found in the scanned scope."),
  returned: z.number().describe("Matches returned in this result."),
  withheld: z.number().describe("Matches not returned because of `limit`."),
  truncated: z
    .boolean()
    .describe(
      "True when the result was cut short (session cap, match/content cap, or an unreadable log), so `total` may be a floor."
    ),
  durationMs: z.number().describe("Execution duration in milliseconds."),
  /** The live session excluded by default; persisted so model-output shaping stays agent-local. */
  excludedSessionId: z.string().optional().describe("Session id omitted from this search, when any."),
  /** Present when the USER aborted the run mid-scan; `matches` is empty because nothing was scanned. */
  cancelled: z.boolean().optional().describe("True when the user aborted the run while this search was running."),
  ...toolOutputBaseSchema.shape,
});

export type SessionSearchOutput = z.infer<typeof sessionSearchOutputSchema>;

/** Match lines the transcript shows; the model still receives every returned match. */
const SEARCH_DISPLAY_MATCHES = 6;
/** Maximum snippet width per displayed match. */
const SEARCH_DISPLAY_SNIPPET_CHARS = 120;

/**
 * Result body for the transcript: the match count plus the newest hits.
 *
 * `session_search` declared only a fold category, so the TUI showed a bare row even though the
 * model got the parsed matches. Same shape as `formatGrepOutput`: a few hits, then a drop count.
 */
function formatSessionSearchDisplay(output: unknown): string | undefined {
  const out = output as { query?: unknown; matches?: unknown; total?: unknown; cancelled?: unknown } | undefined;
  if (!out || !Array.isArray(out.matches)) return undefined;
  // A stopped scan has no matches because nothing was read; the header/row already says
  // "cancelled", so "No matches" here would contradict it.
  if (out.cancelled === true) return "Search cancelled by user.";
  const matches = out.matches as SessionSearchOutput["matches"];
  const query = typeof out.query === "string" ? out.query : "";
  if (matches.length === 0) return query ? `No matches for "${query}"` : "No matches";

  const shown = matches.slice(0, SEARCH_DISPLAY_MATCHES).map((match) => {
    const where = `${match.sessionId}${match.messageIndex !== undefined ? ` #${match.messageIndex}` : ""}`;
    return `  ${where}: ${truncateText(match.snippet, SEARCH_DISPLAY_SNIPPET_CHARS)}`;
  });
  if (matches.length > SEARCH_DISPLAY_MATCHES) {
    shown.push(`  ... and ${matches.length - SEARCH_DISPLAY_MATCHES} more matches`);
  }
  const total = typeof out.total === "number" ? out.total : matches.length;
  return `${total} matches for "${query}":\n${shown.join("\n")}`;
}

/**
 * Create the `session_search` tool.
 *
 * `managed` supplies the current session id so it can be excluded by default (the live
 * conversation already holds it). Pass no `sessionId` to search all other sessions.
 */
export const createSessionSearchTool = ({ context }: { context?: AgentToolContext } = {}) => {
  return defineServerTool({
    name: BUILTIN_TOOL_NAMES.sessionSearch,
    present: { category: "searches", text: formatSessionSearchDisplay },
    description: `Search past conversations in this workspace (earlier sessions from the same project).

Use when the task depends on something discussed before — a decision, a constraint, or a detail no longer in context. Returns parsed matches from the session logs — the complete conversation, including parts the current context has compacted away. Results are newest-session-first, not ranked by relevance.

The current session is excluded unless you pass its \`sessionId\` explicitly. Follow a hit with \`session_read\` to read the surrounding conversation.`,
    inputSchema: z.object({
      query: z
        .string()
        .min(2, { message: "query: must be at least 2 characters" })
        .describe("Literal text to find (case-insensitive). Not a regular expression."),
      sessionId: z
        .string()
        .optional()
        .describe("Restrict the search to one session (also re-includes the current session)."),
      role: z
        .enum(["user", "assistant"])
        .optional()
        .describe(`Only match messages of this role. Defaults to both (${DEFAULT_SEARCH_ROLES.join(", ")}).`),
      since: z
        .number()
        .int({ message: "since: must be an integer (epoch ms)" })
        .optional()
        .describe("Only match messages at or after this time (epoch ms)."),
      until: z
        .number()
        .int({ message: "until: must be an integer (epoch ms)" })
        .optional()
        .describe("Only match messages at or before this time (epoch ms)."),
      limit: z
        .number()
        .int({ message: "limit: must be an integer" })
        .min(1, { message: "limit: must be >= 1" })
        .max(MAX_LIMIT, { message: `limit: must be <= ${MAX_LIMIT}` })
        .optional()
        .describe(`Maximum matches to return. Defaults to ${DEFAULT_LIMIT}.`),
    }),
    outputSchema: sessionSearchOutputSchema,
    execute: async ({ query, sessionId, role, since, until, limit }, { coreEnv, abortSignal }) => {
      return withDuration(async () => {
        const currentSessionId = context?.getSessionId();
        let result: SearchHistoryResult;
        try {
          result = await searchHistory(coreEnv, {
            query,
            sessionId,
            role,
            since,
            until,
            limit: limit ?? DEFAULT_LIMIT,
            // Only the implicit "search everything" case excludes the live session; naming one is explicit intent.
            excludeSessionId: sessionId ? undefined : currentSessionId,
            signal: abortSignal,
          });
        } catch (error) {
          // A stopped scan is not a search failure (same contract as grep/webfetch): settle with the
          // marker so the row reads "cancelled" and the model does not read `matches: []` as "none".
          if (!isAbortError(error, abortSignal)) throw error;
          return {
            query,
            matches: [],
            total: 0,
            returned: 0,
            withheld: 0,
            truncated: false,
            cancelled: true,
          };
        }

        return {
          query,
          matches: result.matches,
          total: result.total,
          returned: result.matches.length,
          withheld: Math.max(0, result.total - result.matches.length),
          truncated: result.truncated,
          ...(sessionId ? {} : currentSessionId ? { excludedSessionId: currentSessionId } : {}),
        };
      });
    },
    toModelOutput({ input, output }: { toolCallId: string; input: unknown; output: SessionSearchOutput }) {
      if (isProjectedModelContent(output)) return output;
      if (output.cancelled) {
        // Empty matches means "nothing was scanned", not "nothing matched".
        return [{ type: "text" as const, content: `[Session search cancelled by user.] ${output.query}` }];
      }
      if (output.matches.length === 0) {
        const note = output.truncated ? " (results may be incomplete: match/content bound reached)" : "";
        const currentId = output.excludedSessionId;
        const asked = (input as { sessionId?: unknown } | undefined)?.sessionId;
        // The default excludes the live session. Say so with the id, or a model that searched for
        // something it just discussed reads "no matches" as "this tool is broken".
        const hint =
          !asked && currentId
            ? ` The current session (${currentId}) is excluded by default; pass sessionId to search it.`
            : "";
        return [{ type: "text" as const, content: `session search "${output.query}": no matches${note}.${hint}` }];
      }

      const lines = output.matches.map((match) => {
        const where = `${match.sessionId}${match.role ? ` · ${match.role}` : ""}${
          match.messageIndex !== undefined ? ` #${match.messageIndex}` : ""
        }`;
        return `- ${where} [${match.surface}]: ${match.snippet}`;
      });
      const withheldNote =
        output.withheld > 0 ? `\n(${output.withheld} more withheld — raise limit or narrow the query)` : "";
      const truncatedNote = output.truncated ? "\n(results may be incomplete: match/content bound reached)" : "";
      const first = output.matches.find((match) => match.messageIndex !== undefined);
      // `#N` is a message index, not a physical JSONL line. Make the next action explicit: the
      // model should follow a hit with `session_read` (which paginates), never `readFile` the log.
      const readHint = first
        ? `\n\nEach #N is a 0-based message index. To read around the first hit:\n` +
          `${BUILTIN_TOOL_NAMES.sessionRead}({ sessionId: "${first.sessionId}", offset: ${Math.max(0, (first.messageIndex ?? 0) - 5)}, limit: 11 })\n` +
          `(subtract a few messages for context; do not readFile the .session.jsonl log with ${BUILTIN_TOOL_NAMES.readFile}).`
        : "";

      return [
        {
          type: "text" as const,
          content: `session search "${output.query}": ${output.returned} of ${output.total} matches\n${lines.join(
            "\n"
          )}${withheldNote}${truncatedNote}${readHint}`,
        },
      ];
    },
  });
};
