/**
 * Local AgentSession command dispatch against ManagedAgent.
 */

import { withCallbackTimeout } from "../agent/extension/callback-timeout.js";
import { IMAGE_GENERATION_EXTENSION_ID } from "../agent/image-generation/extension.js";
import { describeToolPresentations } from "../agent/tools/presentation/describe.js";
import { errorMessage } from "../utils/errors.js";

import {
  imageModelsStatus,
  refreshImageGeneration,
  refreshImageModels,
  updateImageGeneration,
} from "./image-model-commands.js";
import {
  applySessionRename,
  branchSession,
  generateAndApplySessionTitle,
  startNewDiskSession,
} from "./session-lifecycle-commands.js";

import type { AgentSessionCommand, AgentSessionCommandResult } from "./types.js";
import type { PromptRefusalReceipt } from "../agent/run/chat-controller.js";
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

interface LocalSessionDispatchOptions {
  getWorkspaceAgents?: () => ManagedAgent[];
  /**
   * Bound for one extension command callback (`execute` / `getOptions`).
   *
   * Injectable for the same reason the event bus takes `interceptorTimeoutMs`: the production value
   * is 60s, so the only way to prove the bound exists is to run it with a small one. Defaults to
   * `EXTENSION_CALLBACK_TIMEOUT_MS`.
   */
  extensionCommandTimeoutMs?: number;
}

export async function dispatchLocalAgentSessionCommand(
  managed: ManagedAgent,
  command: AgentSessionCommand,
  options: LocalSessionDispatchOptions = {}
): Promise<AgentSessionCommandResult> {
  const commandTimeout = options.extensionCommandTimeoutMs;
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
  //
  // This guard runs before dispatch and before any await, so the switch branches do NOT re-check
  // `isDestroyed` — every case below is either in the safe set or already refused here.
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
        // `awaitTurn: false`: the command receipt is "accepted". The resumed pump streams over the
        // session channels; awaiting it here made a remote `POST /command` hang until the turn ended.
        const receipt: PromptRefusalReceipt = {};
        const outcome = await chat.sendMessage(command.content, { awaitTurn: false, receipt });
        if (outcome === "dropped") {
          // "dropped" covers both a switch and a prompt-hook refusal; name the real cause. The
          // per-call receipt keeps concurrent commands from reading each other's verdict.
          return {
            ok: false,
            code: "failed",
            error: receipt.refusal ?? SESSION_SWITCHING_ERROR,
          };
        }
        return { ok: true };
      }
      case "steer": {
        if (!chat) return { ok: false, code: "failed", error: "Chat controller not initialized" };
        const receipt: PromptRefusalReceipt = {};
        if (!(await chat.steer(command.content, { receipt }))) {
          // "false" covers a switch AND a prompt-hook refusal; name the real cause.
          return {
            ok: false,
            code: "failed",
            error: receipt.refusal ?? SESSION_SWITCHING_ERROR,
          };
        }
        return { ok: true };
      }
      case "followUp": {
        if (!chat) return { ok: false, code: "failed", error: "Chat controller not initialized" };
        const receipt: PromptRefusalReceipt = {};
        if (!(await chat.followUp(command.content, { receipt }))) {
          return {
            ok: false,
            code: "failed",
            error: receipt.refusal ?? SESSION_SWITCHING_ERROR,
          };
        }
        return { ok: true };
      }
      case "queue.pop": {
        if (!chat) return { ok: false, code: "failed", error: "Chat controller not initialized" };
        return { ok: true, data: chat.popQueuedMessage() };
      }
      case "forceSubmit": {
        if (!chat) return { ok: false, code: "failed", error: "Chat controller not initialized" };
        const receipt: PromptRefusalReceipt = {};
        if (!(await chat.forceSubmit(command.content, { receipt }))) {
          return {
            ok: false,
            code: "failed",
            error: receipt.refusal ?? SESSION_SWITCHING_ERROR,
          };
        }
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
        const accepted = await chat.addToolResult(command.toolCallId, command.output, { awaitTurn: false });
        if (accepted === "switching") return { ok: false, code: "failed", error: SESSION_SWITCHING_ERROR };
        if (accepted === "rejected") {
          // Three different reasons end here — not a client tool, already answered, or a shape that
          // fails the tool's `outputSchema` (the specific fault is on `session:diagnostic`). Naming
          // only the first two sent a host with a malformed answer looking for a settled call.
          return {
            ok: false,
            code: "failed",
            error:
              "Tool result rejected: the call is not an unanswered client tool, it was already answered, " +
              "or the result does not match the tool's output schema.",
          };
        }
        return { ok: true };
      }
      case "setClientToolWaiting": {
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
        const result = await applySessionRename(managed, command.name);
        return result.ok
          ? { ok: true, data: { name: result.name } }
          : { ok: false, code: "failed", error: result.error };
      }
      case "rename.generate": {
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
        // Entering plan execution happens within the active plan phase, which bypasses approval
        // prompts for tools still available there; release any parked call through the same policy.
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
        // `configSourceKind` is optional on the summary, so "no MCP manager" is a bare server list
        // rather than a made-up source. Publish through the owner so payload construction and any
        // future dedupe/field policy stay in one place (structural session doubles fall back).
        if (typeof managed.publishMcpState === "function") {
          return { ok: true, data: managed.publishMcpState() };
        }
        const payload = managed.getMcpManager()?.getStatusPayload() ?? { servers: [] };
        managed.getEventBus()?.emit("session:mcp", payload);
        return { ok: true, data: payload };
      }
      case "imageModels.refresh":
        return await refreshImageModels(managed);
      case "imageModels.status":
        return { ok: true, data: await imageModelsStatus(managed) };
      case "imageModels.select":
        return await updateImageGeneration(managed, { selection: command.selection }, options.getWorkspaceAgents);
      case "extension.toggle": {
        const runner = managed.getExtensionRunner();
        if (!runner) {
          return { ok: false, code: "failed", error: "No extension runner" };
        }
        if (command.id === IMAGE_GENERATION_EXTENSION_ID && runner.isBuiltinExtensionId(command.id)) {
          return await updateImageGeneration(managed, { enabled: command.enabled }, options.getWorkspaceAgents);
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
        // Bounded like every other extension callback (`callback-timeout.ts`): a third-party
        // `execute` that awaits a fetch nobody answers used to hang `/foo` forever — the TUI blocked,
        // and a remote host hit its HTTP timeout with no way to cancel (Esc stops the RUN, not this).
        let message: string | undefined;
        try {
          const raw = await withCallbackTimeout(
            Promise.resolve(cmd.execute(args, commandContext)),
            `extension command "${command.name}"`,
            commandTimeout
          );
          message = typeof raw === "string" ? raw : undefined;
        } catch (error) {
          return { ok: false, code: "failed", error: errorMessage(error) };
        }
        // Commands may opt into injecting a user message into the session,
        // driving the agent to act on the command (e.g. /skill <name>).
        if (cmd.injectMessage) {
          let inject: string | undefined;
          try {
            // Bounded like `execute`: this is the same third-party callback surface, one line later.
            const rawInject = await withCallbackTimeout(
              Promise.resolve(cmd.injectMessage(args, message, commandContext)),
              `extension command "${command.name}" inject`,
              commandTimeout
            );
            inject = typeof rawInject === "string" ? rawInject : undefined;
          } catch (error) {
            return { ok: false, code: "failed", error: errorMessage(error) };
          }
          if (inject && inject.trim().length > 0) {
            if (!chat) return { ok: false, code: "failed", error: "Chat controller not initialized" };
            // Same acceptance contract as the `send` command: the injected turn streams through the
            // session channels; awaiting it here made `/skill` / `/remember` over a remote session
            // block for the whole agent loop (and hit the HTTP header timeout the receipt fix removed).
            const receipt: PromptRefusalReceipt = {};
            if ((await chat.sendMessage(inject, { awaitTurn: false, receipt })) === "dropped") {
              // Name the real cause: the message can be dropped by the switch guard OR by a
              // `prompt:submit` veto (including a reserved `<ctx>` shell), and the refusal is the
              // only place that reason exists.
              return {
                ok: false,
                code: "failed",
                error: receipt.refusal ?? SESSION_SWITCHING_ERROR,
              };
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
        // Same bound as `execute`: a menu level is also extension code on the command path.
        let options: Awaited<ReturnType<NonNullable<typeof cmd.getOptions>>>;
        try {
          options = cmd.getOptions
            ? await withCallbackTimeout(
                Promise.resolve(cmd.getOptions(command.args ?? [])),
                `extension command "${command.name}" options`,
                commandTimeout
              )
            : [];
        } catch (error) {
          return { ok: false, code: "failed", error: errorMessage(error) };
        }
        return { ok: true, data: { options } };
      }
      case "session.resume": {
        const data = await managed.restoreSession(command.sessionId);
        await refreshImageGeneration(managed);
        return {
          ok: true,
          data: {
            sessionId: data.id,
            name: data.name,
            model: data.model,
            // Shallow copy of the outer array: `restoreManagedSession` hands the same array to
            // `ui.setMessages()`, so returning it raw lets a host that sorts/splices the reply edit
            // the live transcript (and the next persist writes it to disk). Element objects stay
            // shared — the snapshot documents the same contract ("read-only by contract"), and
            // deep-cloning every message per resume would copy the session.
            uiMessages: [...data.uiMessages],
          },
        };
      }
      case "session.list": {
        const catalog = managed.session.getCatalog();
        if (!catalog) {
          return { ok: false, code: "failed", error: "Session store not available" };
        }
        const sessions = await catalog.list();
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
        const result = await startNewDiskSession(managed);
        if (result.ok) await refreshImageGeneration(managed);
        return result.ok
          ? { ok: true, data: { sessionId: result.sessionId } }
          : { ok: false, code: "failed", error: result.error };
      }
      case "session.clone": {
        const result = await branchSession(managed, {
          mode: "clone",
          ...(command.name ? { name: command.name } : {}),
        });
        if (result.ok) await refreshImageGeneration(managed);
        return result.ok
          ? {
              ok: true,
              data: {
                sessionId: result.sessionId,
                name: result.name,
                model: result.model,
                uiMessages: [...result.uiMessages],
              },
            }
          : { ok: false, code: "failed", error: result.error };
      }
      case "session.fork": {
        const result = await branchSession(managed, {
          mode: "fork",
          upToMessageId: command.upToMessageId,
          ...(command.name ? { name: command.name } : {}),
        });
        if (result.ok) await refreshImageGeneration(managed);
        return result.ok
          ? {
              ok: true,
              data: {
                sessionId: result.sessionId,
                name: result.name,
                model: result.model,
                uiMessages: [...result.uiMessages],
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
        const priorMode = managed.config.providerMode;
        managed.setModel({
          model: command.model,
          modelStyle: command.modelStyle,
          modelBaseURL: command.modelBaseURL,
          modelEntryIndex: command.modelEntryIndex,
          modelEntryId: command.modelEntryId,
          modelApiKey: command.modelApiKey,
          providerMode: command.providerMode,
          modelInfo: command.modelInfo,
        });
        const { config } = managed;
        if (priorMode !== config.providerMode) await refreshImageGeneration(managed);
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
 * Anything that switches the session's approval-prompt bypass ON answers the approvals the run is
 * currently parked on. Auto mode and every active plan phase bypass prompts for tools still available.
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
  // Await the DECISIONS, not the pump: authorization records answers and enqueues without awaiting
  // the rest of the turn, so remote clients see that the parked approval was actually resolved.
  //
  // A failure here is reported, not swallowed: the mode change SUCCEEDS (so the command still returns
  // ok — failing it would tell the host auto/plan approval bypass is off, which is false), but a failed
  // persistence or extension callback can still leave the run parked.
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
