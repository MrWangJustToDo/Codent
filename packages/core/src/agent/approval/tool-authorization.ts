/**
 * The pump's authorization pass: one decision per pending call, produced by `authorizeToolCall`.
 *
 * This is policy, not bookkeeping. The approval coordinator owns answers (a user y/n, auto mode,
 * a teardown denial) and the table/channel writes; this service decides what those answers should
 * be. Splitting them keeps the coordinator from becoming the place where four gates meet again.
 */

import { EXTENSION_DENIED_REASON } from "../../runtime-types/tool-denial.js";
import { errorMessage } from "../../utils/errors.js";
import { parseToolInput } from "../../utils/parse-tool-arguments.js";
import { findLiveApprovalPart, isToolCallPart } from "../stream/message-parts.js";
import { analyzeCommand, createAnalysisContext } from "../tools/builtin/shell/safety/command-analyzer.js";
import {
  evaluateCommandApproval,
  type CommandApprovalDecision,
} from "../tools/builtin/shell/safety/command-approval-policy.js";
import { envOverrideApprovalReason } from "../tools/builtin/shell/safety/env-override-safety.js";
import { BUILTIN_TOOL_NAMES } from "../tools/catalog/tool-names.js";

import { authorizeToolCall } from "./authorize-tool-call.js";
import {
  evaluateMutationApproval,
  isWorkspaceMutationToolName,
  parseMutationApprovalInput,
} from "./mutation-approval.js";

import type { ApprovalRequirement } from "./approval-requirement.js";
import type { ResolvedCoreEnv } from "../../env";
import type { ToolApprovalSource } from "../../runtime-types/agent-event-payloads.js";
import type { Epoch } from "../../runtime-types/epoch.js";
import type { AgentPolicyFacts } from "../mode/policy-facts.js";
import type { ToolCallPart, UIMessage } from "@tanstack/ai";

/** The parts of a `run_command` call that decide its approval verdict. */
export interface RunCommandApprovalInput {
  command: string;
  /** Workspace-relative working directory, as the tool will run it. */
  cwd?: string;
  /** Model-supplied environment overrides, as the host will merge them. */
  env?: Record<string, string>;
}

/** One decision this service asks the coordinator to record. */
export interface ToolAuthorizationRecord {
  approvalId: string;
  toolCallId: string;
  toolName?: string;
  approved: boolean;
  reason?: string;
  source: ToolApprovalSource;
  /** Approved → denied only; see `UpsertToolApprovalInput.overwrite`. */
  overwrite?: "deny";
}

export interface ToolAuthorizationDeps {
  getMessages: () => UIMessage[];
  /** The policy snapshot; absent only on legacy hosts that still use the two-step path. */
  getPolicyFacts?: () => AgentPolicyFacts;
  getApprovalRequirement?: (toolName: string) => ApprovalRequirement | undefined;
  /** Whether the live tool under this name is still the seeded built-in. */
  isIncumbentTool?: (name: string) => boolean;
  isSessionSwitching: () => boolean;
  /**
   * Capture the session/lifecycle/run identity before an await.
   *
   * A switch can start AND complete while an analyzer or extension hook is awaited, so the
   * instantaneous `isSessionSwitching()` check after the await is not enough: the stale decision
   * would land on the target session's transcript. When supplied, the captured epoch guards every
   * resume/deny write.
   */
  captureEpoch?: () => Epoch;
  getCoreEnv: () => ResolvedCoreEnv;
  /** Test/alternate-host seam; defaults to the tree-sitter command policy. */
  evaluateCommandSafety?: (input: RunCommandApprovalInput) => Promise<CommandApprovalDecision | undefined>;
  /** `tool:before:*` for a gated call; the pipeline records a skip as a deny. */
  runToolBeforeHook?: (
    toolCallId: string,
    toolName: string,
    args: unknown
  ) => Promise<{ skip: boolean; reason?: string }>;
  /** @returns whether the decision landed (false = refused by first-decision-wins). */
  recordDecision: (input: ToolAuthorizationRecord) => boolean;
  settle: () => void;
  reportDiagnostic?: (message: string, details?: Record<string, string>) => void;
}

export class ToolAuthorizationService {
  constructor(private readonly deps: ToolAuthorizationDeps) {}

  /**
   * One pass over every pending approval through the authorization pipeline.
   *
   * `ask` stays pending for the user; the caller does not enqueue a pump for it. Returns whether
   * any decision was recorded (the resume path enqueues exactly once when this is true).
   */
  async authorizePendingApprovals(): Promise<boolean> {
    // Nothing read before the switch is safe to write after it.
    if (this.deps.isSessionSwitching()) return false;
    // Capture once for the whole pass: a switch that STARTS and COMPLETES during an awaited
    // analyzer/hook leaves `isSessionSwitching()` false again, while the epoch stays stale through
    // the session generation (and the lifecycle/run generation for a superseded turn).
    const epoch = this.deps.captureEpoch?.();
    // Approval answering is session-scoped, not run-scoped: a parked turn's pump exits and
    // invalidates its token when it waits, yet auto-mode toggled in that window must still answer
    // the pending call and schedule the resume. The lifecycle/session generation still fences a
    // switch/clear/destroy; the run token would reject the valid parked case.
    const isStale = (): boolean => (epoch ? !epoch.isScopeCurrent() : this.deps.isSessionSwitching());

    const facts = this.deps.getPolicyFacts?.();
    if (!facts) return false;
    let handled = false;
    const messages = this.deps.getMessages();
    for (let messageIndex = 0; messageIndex < messages.length; messageIndex += 1) {
      const message = messages[messageIndex]!;
      const parts = message.parts ?? [];
      for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
        const part = parts[partIndex]!;
        if (part.type !== "tool-call") continue;
        const toolCall = part as ToolCallPart;
        const approval = toolCall.approval;
        // Only a gated, unresolved call has a decision to make. A denied call is terminal; an
        // executed one can no longer be protected.
        if (!approval?.id || approval.needsApproval !== true) continue;
        if (approval.approved === false) continue;
        if (toolCall.state === "complete" || toolCall.output !== undefined) continue;
        // Only the LAST live occurrence is the call a decision is about. Processing an earlier
        // part that reuses the same message/toolCall/approval id would re-read the later occurrence
        // and write its verdict there from different arguments.
        const initialLive = findLiveApprovalPart(messages, approval.id);
        if (!initialLive || initialLive.messageIndex !== messageIndex || initialLive.partIndex !== partIndex) {
          continue;
        }
        // Identity of the call this pass started from; the live re-read below must be the same
        // message AND the same exact part occurrence, not merely the same reused id pair.
        const originalMessageId = message.id;
        const originalToolCallId = toolCall.id;
        const originalPartIndex = partIndex;

        const input = parseRunCommandApprovalInput(toolCall);
        // The hook sees the WHOLE call. `input` above is the command-analysis projection
        // (`{command,cwd,env}`), and handing that to `tool:before:*` gave every non-command gated
        // tool (`write_file`, `edit_file`, MCP tools, …) an empty object — and because the ledger
        // caches this outcome for the execution seam, the extension never got a second chance with
        // the real arguments.
        const hookArgs = parseToolInput(toolCall);
        // The name check is already the left conjunct; without a registry the honest default is
        // "this is the built-in command" (the documented fallback), not "skip command safety".
        const isCommand =
          toolCall.name === BUILTIN_TOOL_NAMES.runCommand && (this.deps.isIncumbentTool?.(toolCall.name) ?? true);
        // Workspace-mutation policy is keyed on the seeded built-ins too: a shadowing extension tool
        // with the same name must keep its own declarative gate. It resolves symlinks through
        // CoreEnv (the real target decides sensitivity), so it is awaited below with the rest of the
        // authorization pipeline.
        const isMutation =
          isWorkspaceMutationToolName(toolCall.name) && (this.deps.isIncumbentTool?.(toolCall.name) ?? true);
        const mutationInput = isMutation ? parseMutationApprovalInput(toolCall.name, hookArgs) : undefined;
        // An answered call is not re-decided, but a DENY may still replace it: the analyzer can
        // resolve after the user answered (it awaits CoreEnv while the request is on screen), and
        // execution cannot happen in that window.
        const persisted = approval.approved === true ? "approved" : "pending";
        // Fail closed: the call was gated when it was requested (`approval.needsApproval`), so a
        // missing requirement now (extension disabled, tool swapped) must still ask, not become
        // free. Name alone is not an identity — the approval was granted for the old tool.
        const requirement = this.deps.getApprovalRequirement?.(toolCall.name);
        // Auto and plan execution modes bypass approval prompts, so skip prompt-only command/mutation
        // analysis there. Planning/ready are the exception for `run_command`: they stay read-only,
        // and the shell is a `commands` tool whose write/external capability cannot be read off its
        // category — the analyzer must still run and convert anything not provably read-only into a
        // denial (no prompt is shown; the phases bypass prompts).
        const autoApprove = facts.auto || facts.planAutoApprove;
        const planRestricting =
          facts.planAutoApprove && (facts.planPhase === "planning" || facts.planPhase === "ready");
        let analyzed: CommandApprovalDecision | undefined;
        if (isCommand && input?.command && (!autoApprove || planRestricting)) {
          try {
            analyzed = await this.evaluateCommand({ ...input, command: input.command }, facts);
          } catch (error) {
            if (!planRestricting) throw error;
            analyzed = {
              action: "deny",
              reason: `Plan mode could not verify that this command is read-only: ${errorMessage(error)}`,
            };
          }
        }
        if (isStale()) return false;
        const mutationDecision =
          !autoApprove && mutationInput
            ? await evaluateMutationApproval({ ...mutationInput, coreEnv: this.deps.getCoreEnv() })
            : undefined;
        if (isStale()) return false;
        const planCommandDenied = planRestricting && isCommand && analyzed?.action !== "allow";
        const hardPolicy = planCommandDenied
          ? {
              action: "deny" as const,
              source: "policy" as const,
              reason:
                analyzed?.reason ??
                "Plan mode only allows read-only workspace commands while planning or reviewing. Use /mode execute after the plan is ready.",
            }
          : analyzed?.action === "deny"
            ? {
                action: "deny" as const,
                source: "policy" as const,
                ...(analyzed.reason ? { reason: analyzed.reason } : {}),
              }
            : analyzed?.action === "ask" && analyzed.hard
              ? {
                  action: "ask" as const,
                  source: "policy" as const,
                  ...(analyzed.reason ? { reason: analyzed.reason } : {}),
                }
              : // In normal mode, an env override without an analyzable command must be inspected by the
                // user rather than treated as safe.
                !analyzed && isCommand && input?.env && Object.keys(input.env).length > 0
                ? {
                    action: "ask" as const,
                    source: "policy" as const,
                    reason: envOverrideApprovalReason(Object.keys(input.env)),
                  }
                : undefined;
        const decision = await authorizeToolCall({
          toolName: toolCall.name,
          facts,
          approval: requirement ?? {
            requiresApproval: true,
            source: "declared",
            reason: "approval was requested and the tool's requirement is no longer resolvable",
          },
          ...(hardPolicy ? { hardPolicy } : {}),
          persisted,
          ...(this.deps.runToolBeforeHook
            ? {
                extensionHooks: async () => {
                  const hooked = await this.deps.runToolBeforeHook!(toolCall.id, toolCall.name, hookArgs ?? {});
                  return hooked.skip
                    ? {
                        action: "deny" as const,
                        source: "extension" as const,
                        reason: hooked.reason ?? EXTENSION_DENIED_REASON,
                      }
                    : undefined;
                },
              }
            : {}),
          ...(analyzed
            ? {
                analyzeCommand: async () => ({
                  action: analyzed.action,
                  source: "command-analysis" as const,
                  ...(analyzed.reason ? { reason: analyzed.reason } : {}),
                }),
              }
            : {}),
          ...(mutationDecision ? { analyzeMutation: async () => mutationDecision } : {}),
        });
        if (isStale()) return false;

        // Re-read after the await: the user may have answered while the analyzer was running, and a
        // reuse of the provider-scoped approval id belongs to a DIFFERENT turn/message. Keep only the
        // live part that is still the exact call this pass started from.
        const liveMessages = this.deps.getMessages();
        const at = findLiveApprovalPart(liveMessages, approval.id);
        const liveMessage = at ? liveMessages[at.messageIndex] : undefined;
        const livePart = at ? liveMessage?.parts?.[at.partIndex] : undefined;
        if (
          !at ||
          !liveMessage ||
          originalMessageId === undefined ||
          liveMessage.id !== originalMessageId ||
          at.partIndex !== originalPartIndex ||
          !livePart ||
          !isToolCallPart(livePart) ||
          livePart.id !== originalToolCallId
        ) {
          continue;
        }
        const live = livePart;

        if (persisted === "approved") {
          if (decision.action !== "deny") continue;
          if (live.approval?.approved === false) continue;
          const recorded = this.deps.recordDecision({
            approvalId: approval.id,
            toolCallId: live.id,
            toolName: live.name,
            approved: false,
            reason: decision.reason,
            source: decision.source === "extension" ? "extension" : "policy",
            overwrite: "deny",
          });
          // Only report a replacement that actually happened: a refused write leaves the approval in
          // place, and a diagnostic claiming otherwise sends the reader after a gate that never ran.
          if (recorded) {
            this.deps.reportDiagnostic?.(
              `${decision.source === "extension" ? "An extension hook" : "The command safety policy"} denied ` +
                `"${live.name}" after it was approved; the approval was overridden.`,
              {
                approvalId: approval.id,
                toolCallId: live.id,
                ...(decision.reason ? { reason: decision.reason } : {}),
              }
            );
            handled = true;
          }
          continue;
        }

        if (decision.action === "allow") {
          // Never turn an answered call into an approval: that verdict belongs to the user.
          if (live.approval?.approved !== undefined) continue;
          if (
            this.deps.recordDecision({
              approvalId: approval.id,
              toolCallId: live.id,
              toolName: live.name,
              approved: true,
              source: decision.source === "auto" ? "auto" : "policy",
            })
          ) {
            handled = true;
          }
        } else if (decision.action === "deny") {
          // The user may have approved WHILE the analyzer/extension hook was awaiting: `persisted`
          // was snapshotted before it, so this branch is reached with a `pending` snapshot and an
          // already-approved transcript. A plain deny is then discarded by first-decision-wins and
          // the destructive command runs unchecked. The denial is strictly stricter than the approval
          // it replaces, so it takes the same narrow overwrite the approved-snapshot branch uses.
          const approvedSinceSnapshot = live.approval?.approved === true;
          const recorded = this.deps.recordDecision({
            approvalId: approval.id,
            toolCallId: live.id,
            toolName: live.name,
            approved: false,
            reason: decision.reason ?? `Denied by ${decision.source}`,
            source: decision.source === "extension" ? "extension" : "policy",
            ...(approvedSinceSnapshot ? { overwrite: "deny" as const } : {}),
          });
          if (recorded) {
            if (approvedSinceSnapshot) {
              this.deps.reportDiagnostic?.(
                `${decision.source === "extension" ? "An extension hook" : "The command safety policy"} denied ` +
                  `"${live.name}" after it was approved; the approval was overridden.`,
                {
                  approvalId: approval.id,
                  toolCallId: live.id,
                  ...(decision.reason ? { reason: decision.reason } : {}),
                }
              );
            }
            handled = true;
          }
        }
        // ask → keep pending so the user can approve/deny (y/n).
      }
    }

    if (handled) this.deps.settle();
    return handled;
  }

  private async evaluateCommand(
    input: RunCommandApprovalInput,
    facts: AgentPolicyFacts
  ): Promise<CommandApprovalDecision | undefined> {
    if (this.deps.evaluateCommandSafety) return this.deps.evaluateCommandSafety(input);
    const env = this.deps.getCoreEnv();
    // One basis for analysis and execution. `cwd` decides whether a relative path is inside the
    // workspace, and the tool runs the command from it — analysing from `rootPath` instead made
    // `run_command({ command: "cat ../README.md", cwd: "src" })` ask as an external read even
    // though the same call was allowed on the subagent path (which already resolved it this way).
    //
    // The RAW value goes in: `createAnalysisContext` is the one place that resolves a cwd against
    // the workspace root (resolving here too left two copies of the rule).
    const ctx = await createAnalysisContext(env, input.cwd ? { cwd: input.cwd } : undefined);
    const report = await analyzeCommand(input.command, ctx);
    // The verdict must use the SAME identity the call executes under. A delegated `general` child
    // can reach `run_command` but has no approval UI, so a root verdict (`ask`) would park a call
    // nobody can answer; the subagent verdict turns that into a denial with a readable reason.
    return evaluateCommandApproval(report, {
      agentKind: facts.isSubagent ? "subagent" : "root",
      envOverrides: input.env,
    });
  }
}

/**
 * The `run_command` slice of a tool-call's input: only these three fields decide its verdict.
 *
 * The rest of the call's input is deliberately dropped — the command analyzer must not see fields
 * it would have to reason about — while interception gets the whole shape via `parseToolInput`.
 */
export function parseRunCommandApprovalInput(
  toolCall: ToolCallPart
): { command?: string; cwd?: string; env?: Record<string, string> } | undefined {
  const raw = parseToolInput(toolCall);
  if (!raw || typeof raw !== "object") return undefined;
  const { command, cwd, env } = raw as { command?: unknown; cwd?: unknown; env?: unknown };
  return {
    ...(typeof command === "string" ? { command } : {}),
    ...(typeof cwd === "string" ? { cwd } : {}),
    ...(env && typeof env === "object" ? { env: env as Record<string, string> } : {}),
  };
}
