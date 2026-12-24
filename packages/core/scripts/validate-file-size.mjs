/**
 * File-size guard for every package's source.
 *
 * The design guideline is 400 lines (`.cursor/rules/040`); the enforced ceiling is 800
 * (`eslint max-lines` with `skipBlankLines`). This guard counts the SAME metric (non-blank lines),
 * so the two cannot disagree — the old raw-line count made `server/remote-session-client.ts` fail
 * here while passing ESLint, and it only scanned `packages/core/src`, so the ceiling did not exist
 * for any other package. A package with no `src` (the WXT extension) is walked from its root rather
 * than skipped — the earlier `catch { continue; }` claimed a coverage it did not have.
 * Keep every file above the ceiling in the allowlist with a written reason; fail any new one, and
 * fail an allowlisted file that drops back under (a stale exemption).
 *
 * Run: pnpm --filter @codent/core run validate:file-size
 */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { collectPackageSources, packageNames } from "./helpers/package-sources.mjs";

const MAX_LINES = 800;

/** Existing over-ceiling files (`<package>/<path under src>`). Every entry must still exceed it. */
const ALLOWLIST = new Map([
  [
    "core/managers/managed-agent.ts",
    "Composition root: owns the object graph and its identity/lifecycle state. The file header names the remaining extraction seams (state publication, extension runtime access, background-work ownership) and why each is policy over the same graph rather than a field move.",
  ],
  [
    "core/agent/run/chat-controller.ts",
    "Chat run orchestration: pump admission/continuation, mid-run queue, session-switch refusal contract, approval answering, stream-outcome finalization. Their ORDER is the invariant, so a split has to carry it; the refusal gate and queue drain helpers are the next unit.",
  ],
  [
    "core/managers/services/session-service.ts",
    "Persistence orchestration: write coalescing, lock handover and the restore/adopt transaction are one ordered protocol over the same SessionStore. The next extraction seam is the restore/adopt path.",
  ],
  [
    "core/agent/extension/extension-lifecycle.ts",
    "Extension lifecycle state machine (load/replace/toggle/revoke/destroy). Lease/incarnation guards, replacement retraction and destroy-state fencing share one ordering contract; extracted pieces are extension-teardown.ts, registration-ledger.ts, registration-stacks.ts, turn-context.ts and loader.ts.",
  ],
  [
    "core/agent/ui/ui-channel.ts",
    "UI transcript channel: stream chunk processing, approval/tool result projection, retained bus wiring and turn-start marking all write the same chronological message SoT; extracted pieces are duplicate-tool-calls.ts, turn-start-marker.ts, channel-write.ts and the stream/* helpers.",
  ],
  [
    "core/agent/log/event-log-rules.ts",
    "One exhaustive table: every telemetry event's log level/category/formatter plus the projection suppressions. Splitting it would let a new event land without a decision.",
  ],
  [
    "core/agent/tools/builtin/shell/jobs/registry.ts",
    "Background job registry: create/stream/exit/kill, durable record+log IO, restart restore and the reap hook are one state machine over the same per-job maps. The log writer and record store are already separate modules; splitting the lifecycle would scatter the ownership/epoch checks that keep them consistent.",
  ],
  [
    "core/agent/session/session-lifecycle-service.ts",
    "Session switch is ONE ordered transaction (unload → load → commit → resume-scope reset) whose step list, failure recovery and queue handoff share a single ordering invariant; the read/adopt halves are already separate modules (`session-restore`, `session-flush`). It sat exactly on the 800-line ceiling before the change that registered it (which pushed it to 807), so the entry makes the exemption explicit instead of letting the next unrelated edit fail the guard by surprise.",
  ],
]);

const over = [];
const seen = new Set();
let scanned = 0;
const packages = await packageNames();
for (const pkg of packages) {
  let files;
  try {
    files = await collectPackageSources(pkg);
  } catch {
    continue; // unreadable package (no source tree at all)
  }
  for (const { absolute, relative } of files) {
    scanned += 1;
    const source = await readFile(absolute, "utf8");
    // SAME metric as `eslint max-lines` + `skipBlankLines`.
    const lines = source.split("\n").filter((line) => line.trim().length > 0).length;
    if (lines > MAX_LINES) {
      over.push({ relative, lines, reason: ALLOWLIST.get(relative) });
      if (ALLOWLIST.has(relative)) seen.add(relative);
    }
  }
}

const unexpected = over.filter((entry) => entry.reason === undefined);
assert.deepEqual(
  unexpected.map((entry) => `${entry.relative}:${entry.lines}`),
  [],
  `files over ${MAX_LINES} lines must be added to ALLOWLIST with a reason`
);

const stale = [...ALLOWLIST.keys()].filter((file) => !seen.has(file));
assert.deepEqual(stale, [], "ALLOWLIST entries must still exceed the ceiling; remove the stale entry");

for (const entry of over) console.log(`ok  ${entry.relative} ${entry.lines} lines — allowlisted`);
console.log(`file-size validation passed (${scanned} files across ${packages.length} packages, ceiling ${MAX_LINES})`);
