# Core control-plane inventory

This snapshot was refreshed on 2026-12-25. Generate the gated site list with `node packages/core/scripts/validate-control-plane-writers.mjs --report`; that script is the executable source of truth. The report prints to stdout and does not update this file.

The validator currently tracks 49 sites across seven patterns. Counts can change when the source changes, so rerun the report before relying on them. Labels below come from the validator's historical convergence metadata; they do not claim that each pattern has one current owner.

## Gated sites

| Pattern | Gate label | Sites | Files |
|---|---|---:|---|
| `status-write` | `T3` transition-writer convergence | 13 | `agent/compaction/compaction-controller.ts` 7; `agent/run/run-lifecycle.ts` 2; `agent/state/agent-status-controller.ts` 1; `managers/managed-agent.ts` 3 |
| `epoch-guard-session-id` | Retired; new matches are regressions | 0 | none |
| `epoch-guard-lifecycle` | `E2/E9` lifecycle epoch | 5 | `agent/run/chat-controller.ts` 5 |
| `epoch-guard-staleness` | `E8/E9`; middleware migration remains | 6 | session-staleness, background, repeat-reminder, step-budget, todo-reminder, and turn-context middleware, one each |
| `session-generation` | `S1/S5` session lease | 6 | `agent/session/session-lifecycle-service.ts` 2; `agent/ui/ui-channel.ts` 1; `managers/managed-agent.ts` 3 |
| `session-switching` | `E9` epoch | 15 | tool-authorization 2; chat-controller 3; agent-run-deps 1; managed-agent 4; run-agent 4; chat-host 1 |
| `ownership-write` | `S2` session lease | 4 | `agent-manager.ts` 2; `managed-agent.ts` 2 |

Paths in the final row groups are relative to `packages/core/src/`. The report includes exact paths and line numbers.

## Other current metrics

`node packages/core/scripts/control-plane-metrics.mjs --markdown` reported these values on 2026-12-25:

| Metric | Value |
|---|---:|
| Core source files | 567 |
| Nonblank core lines | 110,301 |
| `ManagedAgent` nonblank lines / public methods | 4,166 / 220 |
| `AgentStatus` values / transition events | 10 / 12 |
| `setStatus` sites / `getStatus()` reader files | 13 / 20 |
| Session ports / members / largest port | 4 / 44 / 19 |
| Validator scripts / control-plane heuristic matches | 308 / 113 |

The validator count is a filename-pattern heuristic, not a proof that every matching script covers the control plane. The script's output is authoritative for refreshed numbers.

## Editing the writer gate

Use the designated owner where possible. If a new file must use a gated mechanism, update the validator allowlist with a reason. Remove stale allowlist entries in the same change that removes their last match. The gate strips comments before scanning.
