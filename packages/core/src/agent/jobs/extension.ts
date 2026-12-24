/**
 * Built-in Jobs extension — keeps background work visible in the footer, both kinds in one line.
 *
 * A `run_in_background` command job or a `run_in_background` task outlives the tool call that
 * started it, and neither streams its output onto the `tool` channel. So without a surface of its
 * own, a unit that runs for minutes is invisible until someone polls it — and its *end* is
 * invisible entirely to anything that cannot reach the job registry (an extension, a remote
 * client): there is nothing to subscribe to.
 *
 * Core therefore pushes the list — the background-work facade notifies its owning agent, which
 * emits `session:jobs` (retained, projected onto the session `jobs` channel) — and this extension
 * renders ONE line into the `footer` surface. One line, not two, because the user's question is
 * "what of mine is still running?" and the answer is the same sentence for a command and a task:
 *
 *     ⏳ 2 running · 1 failed · 2m 14s
 *     ✓ 1 pending
 *     ⏳ 1 command · 1 task · 12s          (both kinds present — see below)
 *
 * (rendered ANSI-styled: an amber glyph, the counts in bright-black gray — see {@link AMBER} /
 * {@link GRAY})
 *
 * The payload crosses a process boundary for remote sessions, so it stays a plain JSON string.
 * Two deliberate shapes, both cheap:
 *
 * - **Elapsed time is the only thing here that changes without an event**, so a 1s tick runs
 *   only while some job is running and is stopped the moment none is. `render` slots already
 *   dedupe identical payloads (`default-extension-ui.ts`), so a tick's cost is this summarizer,
 *   never a host repaint — and the timer is `unref`'d plus cleared in `deactivate()`, so it can
 *   neither hold a host process open nor outlive the extension.
 * - **A unit's row ends when its result is PICKED UP, not when its process exits.** The slot used
 *   to be removed the instant nothing was running, so a unit that finished while the session was
 *   parked (approval pending, `ask_user`, a run the user aborted) vanished exactly when it owed
 *   the most: its completion had not reached the transcript yet. The line now stays, counting
 *   those units as `pending` ("待消费"), until `background-middleware` hands the completion to the
 *   message window — the same transition that sets the durable delivered flag.
 *
 * A finished unit is not listed twice: `pending` counts the finished-and-owed ones, `failed` /
 * `killed` count the outcomes, and an `exited` unit that was picked up contributes nothing (its
 * outcome lives in the transcript).
 */

import { BUILTIN_EXTENSION_ORDER } from "../dispatch-order.js";
import { BUILTIN_EXTENSION_IDS } from "../extension/builtin-ids.js";
import { formatDuration } from "../tools/presentation/format/duration.js";

import { COMMAND_JOB_KIND, TASK_JOB_KIND } from "./background-work.js";

import type { SessionJobSummary } from "../../runtime-types/session-payloads.js";
import type { ExtensionAPI } from "../extension/types.js";

// ============================================================================
// Render shape
// ============================================================================

/** Footer surface + slot key (see `ctx.ui.render`). */
const SURFACE = "footer";
const SLOT = "jobs";

/** Elapsed-time refresh cadence while a job is running (ms). */
const TICK_MS = 1000;

/**
 * ANSI styling for the line.
 *
 * Core cannot reach the host's theme palette (the app layer depends on core, never the reverse),
 * so the color has to travel inside the payload — which the host renderer deliberately preserves
 * (`sanitizeAnsi` keeps SGR while stripping destructive sequences).
 *
 * - `90` (bright black) instead of a hex color deliberately follows the *user's* terminal theme,
 *   which a hardcoded `#8B949E` would not, and it keeps the line at the same weight as the muted
 *   footer it sits in (a bare payload would inherit the terminal's default foreground — usually
 *   the brightest thing in the theme).
 * - The glyph carries the "in progress" cue by itself, so the counts stay quiet rather than the
 *   whole row competing with the transcript.
 *
 * A trailing reset is mandatory, not cosmetic: the payload is rendered inline by the host, so an
 * unterminated SGR would bleed the color into the surrounding footer.
 */
const AMBER = "\u001b[33m";
const GRAY = "\u001b[90m";
const RESET = "\u001b[0m";

/**
 * Order counts appear in — busiest concern first. `exited` is deliberately absent: it is the
 * uninteresting outcome, so a mixed line reads `2 running · 1 failed` rather than burying the
 * failure behind every success. A finished job that has not been picked up is counted separately
 * (see {@link PENDING_LABEL}), because "done, result still owed" is the one state the user has to
 * act on.
 */
const COUNT_ORDER = ["running", "failed", "killed"] as const;

/**
 * Order the per-kind split appears in when both kinds are live. `command` first: it is the older,
 * better-understood kind, so a glance at the line starts with the familiar one.
 */
const KIND_ORDER = [COMMAND_JOB_KIND, TASK_JOB_KIND] as const;

/**
 * What the pending count is called.
 *
 * `pending` is short enough for a footer and states the thing the user needs: the job is over and
 * the result has not been handed over yet. It is deliberately not `done` (that reads as finished
 * and therefore ignorable) and not `unread` (which implies a UI the user owns — this one is owed to
 * the model).
 */
const PENDING_LABEL = "pending";

/**
 * One-line summary for the current list, or `null` when the slot must be removed (nothing is
 * running and nothing is waiting to be picked up). ANSI-styled: amber glyph, bright-black counts,
 * reset-terminated.
 *
 * Elapsed time is the oldest *running* unit's age — the number the user is waiting on. Finished
 * units are not counted into it, so a long-dead completion cannot inflate the line; a line with
 * nothing running therefore carries no duration at all (`✓ 1 pending`), and its glyph becomes a
 * tick because there is no wait in progress. The age is reported in whole seconds
 * (`formatDuration(..., { wholeSeconds: true })`): it re-renders on a 1s tick, so tenths would
 * change on every frame while telling the user nothing a second cannot.
 *
 * **One kind is the common case and must not change.** With a single kind live the line is exactly
 * what the command-only version printed (byte for byte — it is the regression baseline the task
 * support was added behind). Only when both kinds are live does the running count split into one
 * `1 command · 1 task` segment instead of `2 running`, because "2 running" then hides the thing the
 * user wants to know (which kind is still holding the session). Failures/kills/pending stay status
 * words: they are terminal, so which kind produced them is in the transcript, not in the count.
 */
export function summarizeJobs(jobs: readonly SessionJobSummary[], now: number): string | null {
  const counts: Record<SessionJobSummary["status"], number> = { running: 0, exited: 0, killed: 0, failed: 0 };
  const runningByKind: Record<SessionJobSummary["kind"], number> = { command: 0, task: 0 };
  // Running rows only. The split exists to say which kind is still HOLDING the session, so a
  // terminal row must not enter it: counting every row made the line turn `2 running` into
  // `2 task` for the rest of the session the moment one task had finished.
  const runningKinds = new Set<SessionJobSummary["kind"]>();
  let pending = 0;
  let oldestRunningStartedAt = Number.POSITIVE_INFINITY;
  for (const job of jobs) {
    counts[job.status] += 1;
    if (job.status === "running") {
      runningKinds.add(job.kind);
      runningByKind[job.kind] += 1;
    }
    if (job.pendingPickup) pending += 1;
    if (job.status === "running" && job.startedAt < oldestRunningStartedAt) {
      oldestRunningStartedAt = job.startedAt;
    }
  }
  if (counts.running === 0 && pending === 0) return null;

  const parts: string[] = [];
  if (runningKinds.size > 1) {
    for (const kind of KIND_ORDER) if (runningByKind[kind] > 0) parts.push(`${runningByKind[kind]} ${kind}`);
  } else if (counts.running > 0) {
    parts.push(`${counts.running} running`);
  }
  for (const status of COUNT_ORDER) {
    if (status !== "running" && counts[status] > 0) parts.push(`${counts[status]} ${status}`);
  }
  if (pending > 0) parts.push(`${pending} ${PENDING_LABEL}`);
  if (counts.running > 0) parts.push(formatDuration(now - oldestRunningStartedAt, { wholeSeconds: true }));
  const glyph = counts.running > 0 ? "⏳" : "✓";
  return `${AMBER}${glyph}${RESET} ${GRAY}${parts.join(" · ")}${RESET}`;
}

// ============================================================================
// Extension factory
// ============================================================================

/**
 * Create the built-in Jobs extension.
 *
 * Has no tools and no turn-context section: it is pure presentation, so it costs the model
 * nothing and never invalidates the prompt prefix.
 */
export function createJobsExtension(): ExtensionAPI {
  let jobs: SessionJobSummary[] = [];
  let tick: ReturnType<typeof setInterval> | null = null;
  let lastLine: string | null = null;

  const stopTick = (): void => {
    if (tick === null) return;
    clearInterval(tick);
    tick = null;
  };

  return {
    id: BUILTIN_EXTENSION_IDS.jobs,
    // Built-ins are the baseline: they run first in interceptor/transformer chains and lose a
    // same-name tool to a user extension. Loading last must not mean "runs last, wins".
    order: BUILTIN_EXTENSION_ORDER,
    name: "Jobs",
    version: "1.0.0",
    description: "Background work (command jobs and tasks): a one-line running summary in the footer surface",
    activate(ctx) {
      // Redraw from the current list; `render(null)` clears the slot (and is a no-op on an
      // absent slot, so an empty state costs no notification).
      const paint = (): void => {
        const line = summarizeJobs(jobs, Date.now());
        if (line === lastLine) return;
        lastLine = line;
        ctx.ui.render(SURFACE, SLOT, line);
      };

      // The tick exists only to age the elapsed time; it never re-reads the job list.
      const syncTick = (): void => {
        if (!jobs.some((job) => job.status === "running")) {
          stopTick();
          return;
        }
        if (tick !== null) return;
        tick = setInterval(paint, TICK_MS);
        // Never keep a host process alive just to age a footer line.
        (tick as { unref?: () => void }).unref?.();
      };

      // Retained, so a session that already has running jobs paints on the first frame instead
      // of waiting for the next transition.
      ctx.events.observe("session:jobs", (event) => {
        // Child agents emit their own `session:jobs` (a subagent can run background work), and
        // events up-flow to the parent scope — without this filter the root footer renders a
        // child's command/task rows. Same rule the memory extension applies to `message:start`.
        if (event.agentId !== ctx.agentId) return;
        jobs = event.payload.jobs;
        syncTick();
        paint();
      });
    },
    /**
     * The timer is the one resource that must not outlive the extension. Clearing the observer is
     * the runner's job, but a surviving `setInterval` would keep calling `ctx.ui.render` on a
     * released extension — in a long-lived host (the server backing `--remote-session`) that is a
     * timer that runs for the life of the process to age a footer line nobody can see. Idempotent,
     * so it is safe on every teardown path (destroy, disable, re-enable).
     */
    deactivate() {
      stopTick();
      jobs = [];
      lastLine = null;
    },
  };
}
