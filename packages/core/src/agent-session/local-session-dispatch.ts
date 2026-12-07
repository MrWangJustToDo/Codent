/**
 * Local AgentSession command dispatch against ManagedAgent.
 */

import { describeToolPresentations } from "../agent/tools/presentation/describe.js";
import { errorMessage } from "../utils/errors.js";

import type { AgentSessionCommand, AgentSessionCommandResult } from "./types.js";
import type { ManagedAgent } from "../managers/managed-agent.js";

/**
 * Refusal for an interaction offered while a session switch (unload → load) is in flight.
 *
 * The chat controller drops these on purpose (the text belongs to neither transcript). Reporting
 * a failure is what lets a host keep the user's input instead of clearing it on a false `ok`.
 */
const SESSION_SWITCHING_ERROR = "Session is switching — try again when it finishes";

/**
 * Commands allowed on subagent sessions (preview / stop / light housekeeping).
 * Chat send and plan/MCP/extension management stay root-only.
 */
export const SUBAGENT_ALLOWED_COMMANDS = new Set<AgentSessionCommand["type"]>([
  "stop",
  "rename",
  "setClientToolWaiting",
  "respondApproval",
  "addToolResult",
]);

/**
 * Commands that stay valid on a DESTROYED agent because they only read.
 *
 * `session.list` / `plan.list` read the workspace catalogs, `usage.history` reads the global usage
 * store, and `extension.getCommandOptions` reads the command registry (a re-opened nested menu) —
 * none of them touch this dead object's session, tools, bus or log. Everything else mutates an agent
 * whose sink and writer are gone, so it is refused rather than reporting a success nobody can persist.
 */
const DESTROYED_SAFE_COMMANDS = new Set<AgentSessionCommand["type"]>([
  "session.list",
  "plan.list",
  "usage.history",
  "extension.getCommandOptions",
]);

/**
 * Plan commands that MUTATE session state and must not land while a switch is in flight.
 *
 * The dispatcher is the single entry point for TUI / ACP / remote sessions, and these cases both
 * write the plan state and persist it — landing them on the transcript being replaced (or on a
 * target the user has not seen) is the same class the chat paths already refuse. `/mode load` also
 * awaits a disk read, which is exactly the window `/resume` needs.
 */
const PLAN_MUTATIONS = new Set<AgentSessionCommand["type"]>([
  "plan.execute",
  "plan.cancel",
  "plan.save",
  "plan.load",
  "plan.complete",
  // `mode.set` / `mode.toggle` also mutate persisted session state (plan phase, auto flag,
  // reasoning effort). Letting them through during a switch wrote the LEAVING session's policy to
  // memory while the persist was refused, and the subsequent restore overwrote it — a divergence
  // the host could not observe.
  "mode.set",
  "mode.toggle",
  // These three also write persisted session state without sending a message. `rename` rewrites the
  // title, `model.set` / `effort.set` persist the connection + depth. Letting them through during a
  // switch wrote the LEAVING session's identity while the persist was refused, then the restore
  // overwrote the live value — a divergence the host could not observe.
  "rename",
  // The generated-title path also persists a name; without the guard a slow side query can finish
  // inside the unload/load window and write the leaving conversation's title into the target.
  "rename.generate",
  "model.set",
  "effort.set",
]);

export async function dispatchLocalAgentSessionCommand(
  managed: ManagedAgent,
  command: AgentSessionCommand
): Promise<AgentSessionCommandResult> {
  const isSubagent = Boolean(managed.parentId);
  if (isSubagent && !SUBAGENT_ALLOWED_COMMANDS.has(command.type)) {
    return {
      ok: false,
      code: "unsupported",
      error: `Command "${command.type}" is not supported on subagent sessions`,
    };
  }

  const chat = managed.getChatController();

  // A destroyed agent answers nothing that mutates it: its log sink, bus scope and session writer
  // are gone, so a command that returns `ok` writes state nobody can persist or observe (the user
  // sees the setting applied; disk and timeline show nothing). Two classes are exempt: the commands
  // that only READ (a host that still holds the handle — a teardown race, a reopened panel — must be
  // able to list sessions/plans and read global usage), and `stop`, which is a no-op on a dead agent
  // and used to be an idempotent success. Answering "Agent has been destroyed" there turns an ordinary
  // "cancel after close" race into a failure a host may surface.
  if (managed.isDestroyed?.() === true) {
    if (command.type === "stop") return { ok: true };
    if (!DESTROYED_SAFE_COMMANDS.has(command.type)) {
      return { ok: false, code: "failed", error: "Agent has been destroyed" };
    }
  }

  if (PLAN_MUTATIONS.has(command.type) && managed.isSessionSwitching?.() === true) {
    return { ok: false, code: "failed", error: SESSION_SWITCHING_ERROR };
  }

  try {
    switch (command.type) {
      case "send": {
        if (!chat) return { ok: false, code: "failed", error: "Chat controller not initialized" };
        // `dropped` also covers a destroyed agent; name that cause instead of telling the host to
        // retry after a switch that will never happen.
        if (managed.isDestroyed?.() === true) return { ok: false, code: "failed", error: "Agent has been destroyed" };
        // `awaitTurn: false`: the command receipt is "accepted". The resumed pump streams over the
        // session channels; awaiting it here made a remote `POST /command` hang until the turn ended.
        const outcome = await chat.sendMessage(command.content, { awaitTurn: false });
        if (outcome === "dropped") return { ok: false, code: "failed", error: SESSION_SWITCHING_ERROR };
        return { ok: true };
      }
      case "steer": {
        if (!chat) return { ok: false, code: "failed", error: "Chat controller not initialized" };
        if (managed.isDestroyed?.() === true) return { ok: false, code: "failed", error: "Agent has been destroyed" };
        if (!chat.steer(command.content)) return { ok: false, code: "failed", error: SESSION_SWITCHING_ERROR };
        return { ok: true };
      }
      case "followUp": {
        if (!chat) return { ok: false, code: "failed", error: "Chat controller not initialized" };
        if (managed.isDestroyed?.() === true) return { ok: false, code: "failed", error: "Agent has been destroyed" };
        if (!chat.followUp(command.content)) return { ok: false, code: "failed", error: SESSION_SWITCHING_ERROR };
        return { ok: true };
      }
      case "queue.pop": {
        if (!chat) return { ok: false, code: "failed", error: "Chat controller not initialized" };
        return { ok: true, data: chat.popQueuedMessage() };
      }
      case "forceSubmit": {
        if (!chat) return { ok: false, code: "failed", error: "Chat controller not initialized" };
        if (managed.isDestroyed?.() === true) return { ok: false, code: "failed", error: "Agent has been destroyed" };
        if (!chat.forceSubmit(command.content)) return { ok: false, code: "failed", error: SESSION_SWITCHING_ERROR };
        return { ok: true };
      }
      case "stop": {
        if (chat) {
          chat.stop();
        } else {
          managed.abort("user-cancelled", { userCancel: true });
        }
        return { ok: true };
      }
      case "respondApproval": {
        if (!chat) return { ok: false, code: "failed", error: "Chat controller not initialized" };
        if (managed.isDestroyed?.() === true) return { ok: false, code: "failed", error: "Agent has been destroyed" };
        const accepted = await chat.respondToToolApproval(command.approvalId, command.approved, command.reason);
        if (accepted === "switching") return { ok: false, code: "failed", error: SESSION_SWITCHING_ERROR };
        if (accepted === "not-pending") {
          return {
            ok: false,
            code: "failed",
            error: "Approval is no longer pending (already answered, auto-approved, or the turn ended).",
          };
        }
        return { ok: true };
      }
      case "addToolResult": {
        if (!chat) return { ok: false, code: "failed", error: "Chat controller not initialized" };
        if (managed.isDestroyed?.() === true) return { ok: false, code: "failed", error: "Agent has been destroyed" };
        const accepted = await chat.addToolResult(command.toolCallId, command.output, { awaitTurn: false });
        if (accepted === "switching") return { ok: false, code: "failed", error: SESSION_SWITCHING_ERROR };
        if (accepted === "rejected") {
          return {
            ok: false,
            code: "failed",
            error: "Tool result rejected: the call is not an unanswered client tool (or it was already answered).",
          };
        }
        return { ok: true };
      }
      case "setClientToolWaiting": {
        if (managed.isDestroyed?.() === true) return { ok: false, code: "failed", error: "Agent has been destroyed" };
        const outcome = managed.setClientToolWaiting(command.active);
        if (outcome === "switching") return { ok: false, code: "failed", error: SESSION_SWITCHING_ERROR };
        if (outcome === "compacting") {
          return {
            ok: false,
            code: "failed",
            error: "Cannot change the client-tool wait while a compaction is running.",
          };
        }
        if (outcome === "destroyed") return { ok: false, code: "failed", error: "Agent has been destroyed" };
        return { ok: true };
      }
      case "compact": {
        // `ManagedAgent.compact` owns the guard ORDER: switch in flight → compaction running →
        // run active. Re-checking `isRunActive()` here (which itself includes a running
        // compaction) reported a second `/compact` as "the agent is running — stop it first",
        // telling the user to cancel a run that does not exist.
        const result = await managed.compact({ focus: command.focus });
        return result.ok ? { ok: true, data: result } : { ok: false, code: "failed", error: result.error };
      }
      case "rename": {
        const { applySessionRename } = await import("./session-lifecycle-commands.js");
        const result = await applySessionRename(managed, command.name);
        return result.ok
          ? { ok: true, data: { name: result.name } }
          : { ok: false, code: "failed", error: result.error };
      }
      case "rename.generate": {
        const { generateAndApplySessionTitle } = await import("./session-lifecycle-commands.js");
        const result = await generateAndApplySessionTitle(managed);
        return result.ok
          ? { ok: true, data: { name: result.name } }
          : { ok: false, code: "failed", error: result.error };
      }
      case "mode.set": {
        const mode = managed.setAgentMode(command.mode);
        await settleApprovalsIfAutoApproved(managed, chat);
        return { ok: true, data: { mode } };
      }
      case "mode.toggle": {
        const mode = managed.cycleAgentMode();
        await settleApprovalsIfAutoApproved(managed, chat);
        return { ok: true, data: { mode } };
      }
      case "plan.execute": {
        const result = managed.beginPlanExecution({ sendSteer: command.sendSteer });
        // Entering plan execution turns the same auto-approve policy on (`todosSeeded`), so a run
        // parked on an approval must be released by the same rule — not only by a mode switch.
        if (result.ok) await settleApprovalsIfAutoApproved(managed, chat);
        return result.ok
          ? { ok: true, data: result }
          : { ok: false, code: "failed", error: result.error ?? "plan execute failed" };
      }
      case "plan.cancel": {
        const ok = managed.cancelPlanExecution();
        return ok ? { ok: true } : { ok: false, code: "failed", error: "Cannot cancel plan execution" };
      }
      case "plan.save": {
        const result = await managed.savePlanToWorkspace(command.nameHint);
        return result.ok
          ? { ok: true, data: result }
          : { ok: false, code: "failed", error: result.error ?? "plan save failed" };
      }
      case "plan.load": {
        const result = await managed.loadPlanFromWorkspace(command.name);
        return result.ok
          ? { ok: true, data: result }
          : { ok: false, code: "failed", error: result.error ?? "plan load failed" };
      }
      case "plan.list": {
        const files = await managed.listWorkspacePlans();
        return { ok: true, data: { files } };
      }
      case "plan.complete": {
        const result = managed.completePlan();
        return result.ok ? { ok: true } : { ok: false, code: "failed", error: result.error ?? "Cannot complete plan" };
      }
      case "mcp.refresh": {
        const mcp = managed.getMcpManager();
        // `configSourceKind` is optional on the summary, so "no MCP manager" is a bare server list
        // rather than a made-up source.
        const payload = mcp?.getStatusPayload() ?? { servers: [] };
        managed.getEventBus()?.emit("session:mcp", payload);
        return { ok: true, data: payload };
      }
      case "extension.toggle": {
        const runner = managed.getExtensionRunner();
        if (!runner) {
          return { ok: false, code: "failed", error: "No extension runner" };
        }
        const result = await runner.setEnabled(command.id, command.enabled);
        // `session:extensions` is published by the runner's `onExtensionStateChanged` (the state
        // transition owns the notification), including the teardown-error path — the instance IS
        // disabled there, and skipping the frame left remote panels showing an extension whose tools
        // are gone.
        // Enabling/disabling an extension adds or drops its tools, so the presentation
        // catalog changes too — publishers (SSE subscribers) must see the new shape. Route through
        // the owner so its signature de-duplication applies (the runner's batch callback may
        // already have published the same catalog for this change).
        if (typeof managed.publishToolPresentationCatalog === "function") {
          managed.publishToolPresentationCatalog();
        } else {
          managed.getEventBus()?.emit("session:tool-presentation", { descriptors: describeToolPresentations() });
        }
        if (result.ok) {
          return { ok: true, data: result };
        }
        return { ok: false, code: "failed", error: result.message };
      }
      case "extension.invokeCommand": {
        const cmd = managed.getExtensionCommands().find((c) => c.name === command.name);
        if (!cmd) {
          return { ok: false, code: "not_found", error: `Extension command "/${command.name}" not found` };
        }
        const args = command.args ?? [];
        // Live context so a command can reach `ctx.llm` / the conversation, same as a tool or event
        // handler. Resolved per dispatch: a command may run after a session switch.
        const commandContext = managed.getExtensionContextForCommand(command.name);
        const message = await cmd.execute(args, commandContext);
        // Commands may opt into injecting a user message into the session,
        // driving the agent to act on the command (e.g. /skill <name>).
        if (cmd.injectMessage) {
          const inject = await cmd.injectMessage(args, message, commandContext);
          if (inject && inject.trim().length > 0) {
            if (!chat) return { ok: false, code: "failed", error: "Chat controller not initialized" };
            // Same acceptance contract as the `send` command: the injected turn streams through the
            // session channels; awaiting it here made `/skill` / `/remember` over a remote session
            // block for the whole agent loop (and hit the HTTP header timeout the receipt fix removed).
            if ((await chat.sendMessage(inject, { awaitTurn: false })) === "dropped") {
              return { ok: false, code: "failed", error: SESSION_SWITCHING_ERROR };
            }
          }
        }
        return { ok: true, data: message ? { message } : undefined };
      }
      case "extension.getCommandOptions": {
        const cmd = managed.getExtensionCommands().find((c) => c.name === command.name);
        if (!cmd) {
          return { ok: false, code: "not_found", error: `Extension command "/${command.name}" not found` };
        }
        const options = cmd.getOptions ? await cmd.getOptions(command.args ?? []) : [];
        return { ok: true, data: { options } };
      }
      case "session.resume": {
        if (managed.isDestroyed?.() === true) {
          return { ok: false, code: "failed", error: "Agent has been destroyed" };
        }
        const data = await managed.restoreSession(command.sessionId);
        return {
          ok: true,
          data: {
            sessionId: data.id,
            name: data.name,
            model: data.model,
            uiMessages: data.uiMessages,
          },
        };
      }
      case "session.list": {
        const store = managed.getSessionStore();
        if (!store) {
          return { ok: false, code: "failed", error: "Session store not available" };
        }
        const sessions = await store.list();
        return {
          ok: true,
          data: {
            sessions: sessions.map((s) => ({
              id: s.id,
              name: s.name,
              model: s.model,
              updatedAt: s.updatedAt,
              createdAt: s.createdAt,
            })),
          },
        };
      }
      case "session.new": {
        const { startNewDiskSession } = await import("./session-lifecycle-commands.js");
        const result = await startNewDiskSession(managed);
        return result.ok
          ? { ok: true, data: { sessionId: result.sessionId } }
          : { ok: false, code: "failed", error: result.error };
      }
      case "session.clone": {
        const { branchSession } = await import("./session-lifecycle-commands.js");
        const result = await branchSession(managed, {
          mode: "clone",
          ...(command.name ? { name: command.name } : {}),
        });
        return result.ok
          ? {
              ok: true,
              data: {
                sessionId: result.sessionId,
                name: result.name,
                model: result.model,
                uiMessages: result.uiMessages,
              },
            }
          : { ok: false, code: "failed", error: result.error };
      }
      case "session.fork": {
        const { branchSession } = await import("./session-lifecycle-commands.js");
        const result = await branchSession(managed, {
          mode: "fork",
          upToMessageId: command.upToMessageId,
          ...(command.name ? { name: command.name } : {}),
        });
        return result.ok
          ? {
              ok: true,
              data: {
                sessionId: result.sessionId,
                name: result.name,
                model: result.model,
                uiMessages: result.uiMessages,
                ...(result.forkText ? { forkText: result.forkText } : {}),
              },
            }
          : { ok: false, code: "failed", error: result.error };
      }
      case "usage.history": {
        const weeks = Math.min(52, Math.max(1, Math.floor(command.weeks ?? 12)));
        const history = await managed.usageHistory.getHistory(weeks);
        return { ok: true, data: { weeks, ...history } };
      }
      case "effort.set": {
        managed.setReasoningEffort(command.effort);
        return { ok: true, data: { effort: managed.getReasoningEffort() } };
      }
      case "model.set": {
        managed.setModel({
          model: command.model,
          modelStyle: command.modelStyle,
          modelBaseURL: command.modelBaseURL,
          modelApiKey: command.modelApiKey,
          modelInfo: command.modelInfo,
        });
        const { config } = managed;
        return {
          ok: true,
          data: { model: config.model, modelStyle: config.modelStyle, modelBaseURL: config.modelBaseURL },
        };
      }
      default: {
        const _exhaustive: never = command;
        return { ok: false, code: "invalid", error: `Unknown command: ${JSON.stringify(_exhaustive)}` };
      }
    }
  } catch (error) {
    const message = errorMessage(error);
    return { ok: false, code: "failed", error: message };
  }
}

/**
 * Anything that switches the session's auto-approve policy ON answers the approvals the run is
 * currently parked on. Two commands can do it: a mode change (`mode.set` / `mode.toggle` → auto) and
 * entering plan execution (`todosSeeded` turns the plan's own auto-approve on).
 *
 * The rule lives here — the ONE path every host shares — rather than in a host command. The TUI's
 * `/mode` used to approve pending approvals itself, which is why ACP and remote sessions (same
 * `mode.set` dispatch, no app layer) silently left the run suspended, and why `mode.toggle`
 * (Shift+Tab) did not do it even in the TUI. One definition: the policy decides, the chat controller
 * settles.
 */
async function settleApprovalsIfAutoApproved(
  managed: ManagedAgent,
  chat: ReturnType<ManagedAgent["getChatController"]>
): Promise<void> {
  if (!chat || !managed.shouldAutoApprovePendingTools()) return;
  // Await the DECISIONS, not the pump: `authorizeAndResume` records answers through
  // `authorizeToolCall` (which may await the command analyzer) and then enqueues the pump without
  // awaiting it. A caller that resolves before the decisions are durable made a remote client see
  // "auto enabled" with the old approval still pending.
  //
  // A failure here is reported, not swallowed: the mode change SUCCEEDS (so the command still returns
  // ok — failing it would tell the host auto is off, which is false), but the run stays parked on a
  // question nobody answered. That was previously indistinguishable from "there was nothing to
  // answer": auto on, approval still pending, pump not resumed, and no event or log row at all.
  try {
    await chat.authorizeAndResume();
  } catch (error) {
    managed.emitDiagnostic("session", "Auto mode could not answer the pending approval(s); they are still pending", {
      level: "warn",
      error: errorMessage(error),
      data: { pendingApprovals: managed.getL1State().pendingApprovalCount ?? 0 },
    });
  }
}
