/**
 * Per-agent tool service — creation/registration lifecycle on top of {@link AgentToolRegistry}.
 *
 * The registry is the only owner of the live tool record and dispatch stacks. This service
 * creates extension tools, wires owner/rank, and publishes the catalog; it deliberately holds no
 * environment, runner, or UI state.
 */

import { normalizeModelToolContent } from "../../agent/compaction/tool-compact/parse-tool-message.js";
import { getBuiltinToolPresentation } from "../../agent/tools/presentation/builtin.js";
import { describeToolPresentations } from "../../agent/tools/presentation/describe.js";
import { defineServerTool } from "../../agent/tools/runtime/define-tool.js";
import { AgentToolRegistry, type ResolvedAgentTool } from "../../agent/tools/runtime/tool-registry.js";

import type { ApprovalRequirement } from "../../agent/approval/approval-requirement.js";
import type { DispatchRank } from "../../agent/dispatch-order.js";
import type { ExtensionToolDefinition } from "../../agent/extension";
import type { ExtensionContext } from "../../agent/extension/types.js";
import type { ToolsRecord } from "../../agent/tools/catalog/tool-set.js";
import type { ToolPresentation, ToolPresentationInfo } from "../../agent/tools/presentation/types.js";
import type { ToModelOutputDecorator, ToModelOutputFn } from "../../agent/tools/runtime/contract.js";

export interface AgentToolRegistrationContext {
  /** Owner of this registration (extension id or agent-scoped id). */
  ownerId: string;
  rank?: DispatchRank;
  /** Structured warn sink; supplied by the owning agent. */
  warn?: (message: string) => void;
  /** Called after the live tools record changes. */
  onToolsChanged?: () => void;
  /** Fallback agent id for tools that register outside a run context. */
  agentId?: string;
  /**
   * The registering extension's live context, resolved per call. Extension tools receive it as their
   * third `execute` argument so they can reach `ctx.llm`, the run signal and the conversation.
   */
  getExtensionContext?: () => ExtensionContext | undefined;
  /**
   * The registration comes from a CORE-SHIPPED extension. Rendering only: built-in presentation
   * table fallback + compact folding. Never derived from dispatch `order` — see
   * `agent/extension/builtin-origin.ts`.
   */
  builtin?: boolean;
}

export class AgentToolService {
  private registry: AgentToolRegistry;
  private readonly decorators = new Map<
    string,
    Array<{
      ownerId: string;
      fn: ToModelOutputDecorator;
      liveTool: ResolvedAgentTool["tool"];
      /** Explicit incumbent intent: wrap the seeded implementation, not whichever tool was live. */
      followIncumbent: boolean;
      /** Match by tool NAME (the hook-note decorator targets whichever implementation runs). */
      followName: boolean;
    }>
  >();

  /**
   * Per-name record objects already adopted as incumbents.
   *
   * The point is to skip `seed`'s stack work for names whose record entry did not change — see
   * {@link useTools}. Cleared when the record itself is replaced.
   */
  private readonly adopted = new Map<string, unknown>();

  constructor(tools: ToolsRecord = {}) {
    this.registry = new AgentToolRegistry(tools);
    this.useTools(tools);
  }

  /**
   * Bind the live record. Its identity is stable for the lifetime of an agent; replacing it after
   * tools have been registered would discard extension stacks and owner/rank information.
   *
   * Callers must pass the agent's LIVE record (`getTools()`), never a filtered copy: the pruning below
   * removes every adopted entry whose name the record does not carry, which is only correct when the
   * record is the whole truth.
   */
  useTools(tools: ToolsRecord): ToolsRecord {
    if (this.registry.getToolsRecord() !== tools) {
      if (this.registry.hasOwnerClaims()) {
        throw new Error("AgentToolService tools record cannot be replaced after extension tools register");
      }
      this.registry = new AgentToolRegistry(tools);
      this.adopted.clear();
    }
    // Adopt host writes into the live record. This cannot be a "record identity unchanged ⇒ skip"
    // fast path: a host writes into the record directly (`agent-bootstrap` fills `tools.task`) and
    // relies on this pass to adopt it as the incumbent — skipping that made unloading an extension
    // delete the host tool instead of restoring it (validate-extension-tool-restore §3b).
    //
    // Comparing the per-name OBJECT identity instead keeps the read cheap: the common case is one Map
    // lookup per name, and only names that actually changed pay `seed`'s per-stack work
    // (`stack.find` + `pickTopByRank`). This is on every presentation/approval query, so the
    // difference is per tool part rather than per session.
    for (const name in tools) {
      const tool = tools[name];
      if (this.adopted.get(name) === tool) continue;
      this.registry.seed(name, tool);
      this.adopted.set(name, tool);
    }
    // Drop names the record no longer carries. An unloaded extension tool loses its record entry,
    // but this map kept holding the tool object — and with it the `execute` and
    // `getExtensionContext` closures that reach back into the runner and the extension module. A
    // process that toggles extensions repeatedly grew one entry per name it had ever registered.
    // The loop above walks the live record, so this prune is exhaustive by construction.
    for (const name of this.adopted.keys()) {
      if (!Object.hasOwn(tools, name)) this.adopted.delete(name);
    }
    return this.registry.getToolsRecord();
  }

  getToolsRecord(): ToolsRecord {
    return this.registry.getToolsRecord();
  }

  /**
   * Seed one host-built built-in into the live record and registry.
   *
   * Bootstrap used to write `managed.tools[name] = …` directly, which left the registry unaware
   * until some later `useTools()` re-seeded it: `getApprovalRequirement()`, `resolvePresentation()`
   * and the presentation catalog all omitted the tool in the meantime (the `task` tool was the
   * case). Seeding keeps the record and the dispatch stack in lockstep from the same write.
   */
  seedTool(name: string, tool: ToolsRecord[string]): void {
    this.registry.seed(name, tool);
    // Record it here too: otherwise every later `useTools` sees a name it has never adopted and
    // repeats `seed`'s stack work for it (a no-op, but the cost the identity check exists to avoid).
    this.adopted.set(name, tool);
  }

  resolve(name: string): ResolvedAgentTool | undefined {
    const entry = this.registry.resolve(name);
    if (!entry) return undefined;
    const decorators = this.decorators.get(name);
    if (!decorators || decorators.length === 0) return entry;
    // Metadata belongs to the LIVE tool — the same rule `ToolRegistry.resolve` applies to `present`
    // and `toModelOutput`. Four ways to match:
    //   - name follow (`followName`, used by hook-note decorators): the name is configuration-owned,
    //     so wrap whatever implementation currently runs under it;
    //   - identity: the tool this decorator was registered against is still live;
    //   - same owner: `ctx.registerTool` is replace-by-owner, so a re-registration builds a new
    //     object while the decorator keeps describing that owner's entry;
    //   - explicit incumbent intent (`followIncumbent`, used by core's built-ins): the decorator
    //     targets the seeded implementation, so it applies while that implementation is live —
    //     whether or not a user extension was shadowing the name when it registered, and after that
    //     shadow is removed (dropping it there made LSP diagnostics vanish for the rest of the
    //     session, including when LSP activated AFTER a startup shadow).
    // A decorator registered against an extension's tool never leaks onto the built-in once that
    // extension is disabled: it has no incumbent intent, and `entry.ownerId` is then a different
    // owner. For `followIncumbent`, `liveTool !== undefined` keeps "registered before anything
    // existed" meaning "wraps nothing".
    const incumbentLive = this.registry.isIncumbent(name);
    const applicable = decorators.filter((decorator) => {
      if (decorator.followName) return true;
      // A followIncumbent decorator targets the SEEDED built-in only. Matching its captured
      // `liveTool` by identity let a decorator registered while a user extension was shadowing the
      // name (LSP/hooks activate after user extensions) bind to the SHADOW object — the decorator
      // then applied to the wrong implementation and was order-dependent.
      if (decorator.followIncumbent) return incumbentLive && decorator.liveTool !== undefined;
      return decorator.liveTool === entry.tool || decorator.ownerId === entry.ownerId;
    });
    if (applicable.length === 0) return entry;
    // A tool with no handler of its own still runs the decorator chain: the base is the identity
    // (the same JSON normalization the framework applies), not "skip the decorator". Without this,
    // `registerToolOutputDecorator` silently did nothing for client tools and third-party tools.
    let chain: ToModelOutputFn = entry.toModelOutput ?? ((ctx) => normalizeModelToolContent(ctx.output));
    for (const decorator of applicable) {
      const prev = chain;
      chain = async (ctx) => decorator.fn(ctx, prev);
    }
    return { ...entry, toModelOutput: chain };
  }

  /** Register an agent-scoped model-output decorator; the returned disposer removes only it. */
  registerDecorator(
    toolName: string,
    fn: ToModelOutputDecorator,
    ownerId: string,
    options: { followIncumbent?: boolean; followName?: boolean } = {}
  ): () => void {
    // Capture the live tool this decorator was written for. `undefined` (registered before the tool
    // exists) applies once the SAME owner registers it — the `ownerId` match in `resolve` covers
    // that case — but never to whatever another owner later puts under the name.
    const liveTool = this.registry.resolve(toolName)?.tool;
    const entry = {
      ownerId,
      fn,
      liveTool,
      followIncumbent: options.followIncumbent === true,
      followName: options.followName === true,
    };
    const list = this.decorators.get(toolName) ?? [];
    list.push(entry);
    this.decorators.set(toolName, list);
    return () => {
      const current = this.decorators.get(toolName);
      if (!current) return;
      const index = current.indexOf(entry);
      if (index < 0) return;
      current.splice(index, 1);
      if (current.length === 0) this.decorators.delete(toolName);
    };
  }

  /** Remove every decorator registered by an owner. */
  removeDecoratorOwner(ownerId: string): void {
    for (const [toolName, entries] of this.decorators) {
      const remaining = entries.filter((entry) => entry.ownerId !== ownerId);
      if (remaining.length === 0) this.decorators.delete(toolName);
      else this.decorators.set(toolName, remaining);
    }
  }

  list(): ResolvedAgentTool[] {
    return this.registry.list();
  }

  /** The live tool's declarative approval requirement (undefined when no tool is registered). */
  getApprovalRequirement(name: string): ApprovalRequirement | undefined {
    return this.resolve(name)?.approval;
  }

  /** Whether the live tool under `name` is still the seeded built-in (not an extension's). */
  isIncumbent(name: string): boolean {
    return this.registry.isIncumbent(name);
  }

  /**
   * Whether the live implementation is core's own — the seeded built-in OR a built-in extension's
   * tool (see `builtin-origin.ts` for the list). This is the RENDERING question; see
   * {@link AgentToolRegistry.isCoreImplementation}.
   */
  isCoreImplementation(name: string): boolean {
    return this.registry.isCoreImplementation(name);
  }

  /**
   * The one presentation resolution rule: the live entry's descriptor, else the built-in table only
   * for a CORE implementation this agent was seeded with or a built-in extension registered. A
   * shadowing extension tool without its own `present` is undeclared rather than borrowing a
   * descriptor for a different output shape.
   */
  resolvePresentation(name: string): ToolPresentation | undefined {
    const declared = this.resolve(name)?.present;
    // The built-in fallback is only for a CORE implementation: an extension shadowing a built-in
    // name must not inherit its output schema (that is what the incumbent/built-in distinction
    // answers). Built-in extensions register like any other extension, so `isIncumbent` alone
    // dropped the header `summary` for every `lsp_*` / `memory_*` / skills tool.
    const builtin = this.registry.isCoreImplementation(name) ? getBuiltinToolPresentation(name) : undefined;
    if (!builtin) return declared;
    if (!declared) return builtin;
    // Field-wise merge: the tool's own declaration wins, the built-in table supplies what it does
    // not declare (the header `summary`). This is what keeps `present` the single source instead of
    // `compute-display` re-deriving the summary from the name.
    return { ...builtin, ...declared };
  }

  catalog(): ToolPresentationInfo[] {
    return describeToolPresentations(
      this.registry.list().map((entry) => entry.name),
      (name) => this.resolvePresentation(name)
    ).map((info) => ({
      ...info,
      // The one field a host cannot derive from the name: which implementation is live. A built-in
      // extension's tool is core's own, so it must read as `builtin` here too — the app's compact
      // fold and the remote publisher both derive "may a built-in renderer handle this row?" from
      // this field, and answering `extension` made local and remote disagree.
      origin: this.registry.isCoreImplementation(info.name) ? "builtin" : "extension",
    }));
  }

  /** Create and register an extension tool under its owner. */
  register(def: ExtensionToolDefinition, ctx: AgentToolRegistrationContext): void {
    const existing = (this.getToolsRecord() as Record<string, unknown>)[def.name];
    // Covering a BUILT-IN is a supported, expected capability; only a same-name claim held by a
    // DIFFERENT extension is worth warning about (an extension fighting another extension).
    // Requiring a resolvable owner avoids the false positive where the record holds the host-built
    // tool but the registry has no stack for it yet (bootstrap seeds them in that order).
    const owner = this.registry.resolve(def.name)?.ownerId;
    if (existing && owner !== undefined && owner !== ctx.ownerId && !this.registry.isIncumbent(def.name)) {
      // Neutral by construction: the winner is decided by dispatch rank, so this claim may be the
      // one that runs or the one that is buried. Saying "overwriting" told an operator the opposite
      // of what happened whenever the new claim ranked lower.
      ctx.warn?.(
        `Tool "${def.name}" is already registered by another extension; dispatch order decides which implementation runs`
      );
    }

    const serverTool = defineServerTool({
      name: def.name,
      description: def.description,
      inputSchema: def.inputSchema,
      outputSchema: def.outputSchema,
      lazy: def.lazy,
      needsApproval: def.needsApproval,
      // The definition owns the deadline wrapper (`withTimeoutAbort`) and sets `ctx.timeoutMs`.
      // The service used to wrap this path itself and never pass the declaration down, so an
      // extension tool's `ctx.timeoutMs` was unreachable; one wrapper now serves both registration
      // paths (and reports the same timeout error).
      timeoutMs: def.timeoutMs,
      execute: async (args, toolCtx) =>
        def.execute(
          args,
          {
            toolCallId: toolCtx.toolCallId,
            abortSignal: toolCtx.abortSignal,
            deadlineSignal: toolCtx.deadlineSignal,
            timeoutMs: toolCtx.timeoutMs,
            agentId: toolCtx.agentId ?? ctx.agentId,
            // Forward the owning runtime's env. An extension tool that executes another tool
            // (code-mode's `external_*` bindings) must hand this down, or the nested call falls
            // back to the process-ambient workspace.
            coreEnv: toolCtx.coreEnv,
          },
          ctx.getExtensionContext?.()
        ),
      present: def.present,
      metadata: def.metadata,
      toModelOutput: def.toModelOutput,
    });

    this.registry.register(def.name, serverTool, ctx.ownerId, ctx.rank, ctx.builtin);
    ctx.onToolsChanged?.();
  }

  /** Remove one owner's claim over a tool and restore the next ranked entry. */
  unregisterOwner(
    name: string,
    ownerId: string,
    ctx: Omit<AgentToolRegistrationContext, "rank"> = { ownerId }
  ): boolean {
    if (!this.registry.unregisterOwner(name, ownerId)) return false;
    ctx.onToolsChanged?.();
    return true;
  }
}
