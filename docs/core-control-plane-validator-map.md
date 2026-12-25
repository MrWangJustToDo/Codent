# Control-plane validator map

This page lists the current checks that cover session, run, mode, approval, and status behavior. The counts below come from the repository on 2026-12-25; scripts are the source of truth.

Run the complete Core validation suite with `node scripts/run-all-validators.mjs --dir packages/core`. The control-plane metrics script currently finds 308 validator scripts and 113 filename-pattern matches. The latter is a heuristic, not a coverage guarantee.

## Current focused checks

| Area | Checks |
|---|---|
| Writer inventory | `validate:control-plane-writers`; prints the current gated sites with `--report` |
| Session and ownership | `validate:session-ownership`, `validate:session-lease-matrix`, `validate:session-switch-safety`, `validate:session-branching`, `validate:local-agent-session`, `validate:agent-session-host` |
| Epoch and stale writes | `validate:epoch-equivalence`, `validate:epoch-single-source`, `validate:session-staleness`, `validate:background-task` |
| Approval and command safety | `validate:authorize-matrix`, `validate:approval-descriptor`, `validate:approval-decisions`, `validate:auto-mode-approvals`, `validate:command-safety-readonly`, `validate:tool-before-hook` |
| Mode and plan | `validate:mode-single-read`, `validate:mode-coordinator`, `validate:plan-lifecycle`, `validate:plan-verification` |
| Status and run lifecycle | `validate:state-transition-matrix`, `validate:agent-status`, `validate:agent-run-finalization`, `validate:run-finalizer`, `validate:run-stream-recovery`, `validate:task-run-state` |
| Structure | `validate:layer-boundaries`, `validate:module-organization`, `validate:file-size`, `validate:jsdoc-attachment`, `validate:core-public-exports` |

Run a focused check with `pnpm --filter @codent/core run validate:<name>`. Check `packages/core/package.json` before relying on a command name; this list is a navigation aid, not an exhaustive manifest.

## Historical convergence plan

The original P0–P5 task mapping and acceptance criteria are preserved in `docs/core-control-plane-convergence-tasks.md`. They describe a proposed migration, not a current project board. Use `docs/core-control-plane-inventory.md` for the latest writer and metric snapshot, and inspect source plus executable validators for current behavior.
