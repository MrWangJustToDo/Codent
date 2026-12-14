import { z } from "zod";

import { AGENT_PROFILE_IDS } from "../../runtime-types/agent-profile.js";
import { LOG_LEVELS } from "../agent-log/types.js";

import type { LogCategory, LogEntry, LogScope } from "../agent-log/types.js";

/**
 * Log **entry schemas** — the validation boundary of the log extension, not of the seam.
 *
 * These live in `agent/log/` (not `agent/agent-log/`, where they were written) because the only
 * runtime consumer is `jsonl-file-sink.ts`, which validates every entry before writing it — an
 * artefact of log *policy*, which the extension owns. Placing them here is what keeps the two log
 * domains one-directional at the value level:
 *
 * - `agent/log/` → `agent-log/`: the entry TYPES (`LogEntry` et al.) plus the log-level vocabulary's
 *   runtime list (`LOG_LEVELS`), which moved to `agent-log/types.ts` so the union, the env parser and
 *   the schema derive from one declaration. The value edges land on leaf modules (that file pulls
 *   only `runtime-types`), so there is still no module-level value cycle.
 * - `agent/agent-log/` → `agent/log/`: the sink and this schema, which is the direction the policy
 *   dependency already runs.
 *
 * While the schemas sat under `agent-log/`, `agent/log/` held two value edges into that domain
 * (`jsonl-file-sink → schemas`, `extension → lifecycle-guards`) against one value edge back
 * (`agent-log → jsonl-file-sink`) — a directory-level cycle, even though no module-level path ever
 * closed (the schema and type modules are leaves). New code imports them from here; the
 * `agent-log/` barrel no longer re-exports them.
 */

// ============================================================================
// Zod Schemas
// ============================================================================

export const logLevelSchema = z.enum(LOG_LEVELS);

const logCategories = [
  "agent",
  "chat",
  "llm",
  "tool",
  "approval",
  "compaction",
  "skill",
  "memory",
  "hooks",
  "extension",
  "system",
  // Kept in sync with the `LogCategory` union in ./types.ts — the list is
  // declared twice, and a category missing here is rejected by
  // `logEntrySchema` at write time (the entry silently never lands).
  "side-query",
] as const satisfies readonly LogCategory[];

/**
 * Compile-time guard for the other drift direction: `satisfies` above rejects an entry that is not
 * a `LogCategory`, while this rejects a union member missing from the array. Without it, adding a
 * category to `LogCategory` and forgetting the array produces a schema that silently refuses
 * entries the code now emits.
 */
type AssertNever<T extends never> = T;
// Compile-time guard, deliberately not exported: it exists so adding a `LogCategory` without its
// runtime array member fails to type-check. The alias has no consumer beyond the checker.
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type LogCategoryCoverage = AssertNever<Exclude<LogCategory, (typeof logCategories)[number]>>;
export const logCategorySchema = z.enum(logCategories);

export const logEntrySchema = z.strictObject({
  scope: z.strictObject({
    profile: z.enum(AGENT_PROFILE_IDS),
    taskCallId: z.string().optional(),
    agentId: z.string().optional(),
  }),
  id: z.string(),
  timestamp: z.number(),
  level: logLevelSchema,
  category: logCategorySchema,
  message: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
  error: z
    .strictObject({
      name: z.string(),
      message: z.string(),
      stack: z.string().optional(),
    })
    .optional(),
  tags: z.array(z.string()).optional(),
  run: z.string().optional(),
  sessionId: z.string().optional(),
  event: z.string().optional(),
});

/**
 * Compile-time guard for the FIELD set, the same drift direction the category guard covers.
 *
 * `LogEntry` and this schema are two declarations of one shape. The schema is `strictObject` and
 * the sink rejects an entry that fails it, so adding a field to `LogEntry` and forgetting this
 * object does not corrupt a row — it silently drops EVERY row (the agent looks healthy and the
 * log file stays empty). Keys must match in both directions.
 */
type LogEntrySchemaFieldCoverage = AssertNever<
  | Exclude<keyof LogEntry, keyof z.infer<typeof logEntrySchema>>
  | Exclude<keyof z.infer<typeof logEntrySchema>, keyof LogEntry>
>;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type LogEntrySchemaCoverage = LogEntrySchemaFieldCoverage;

/**
 * The same guard for the two NESTED objects.
 *
 * The top-level check above compares only top-level keys, so a field added to `LogScope` (or to
 * `LogEntry["error"]`) while `schemas.ts` stayed behind passes type-checking — and because both are
 * `strictObject`, the sink then rejects EVERY entry: the agent looks healthy and the log file stays
 * empty, with one 60s-throttled `console.error` as the only evidence. `agentId` / `taskCallId` were
 * added to `LogScope` exactly this way, which is why these two exist.
 */
type LogScopeSchemaCoverage = AssertNever<
  | Exclude<keyof LogScope, keyof z.infer<typeof logEntrySchema>["scope"]>
  | Exclude<keyof z.infer<typeof logEntrySchema>["scope"], keyof LogScope>
>;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type LogScopeCoverage = LogScopeSchemaCoverage;

type LogErrorSchemaCoverage = AssertNever<
  | Exclude<keyof NonNullable<LogEntry["error"]>, keyof NonNullable<z.infer<typeof logEntrySchema>["error"]>>
  | Exclude<keyof NonNullable<z.infer<typeof logEntrySchema>["error"]>, keyof NonNullable<LogEntry["error"]>>
>;
// eslint-disable-next-line @typescript-eslint/no-unused-vars
type LogErrorCoverage = LogErrorSchemaCoverage;
