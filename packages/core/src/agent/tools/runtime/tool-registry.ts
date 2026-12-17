/**
 * Per-agent tool registry — ownership, dispatch rank, live resolution, and the tools record.
 *
 * This is pure state: it does not create tools, read the environment, or know about extensions.
 * `AgentToolService` is the orchestration layer that registers and unregisters entries.
 */

import { compareCodeUnits } from "../../../utils/code-unit-order.js";
import { resolveApprovalRequirement, type ApprovalRequirement } from "../../approval/approval-requirement.js";
import { INCUMBENT_RANK, pickTopByRank } from "../../dispatch-order.js";

import { getToolMetadata } from "./define-tool.js";

import type { ToModelOutputFn } from "./contract.js";
import type { DispatchRank } from "../../dispatch-order.js";
import type { ToolsRecord } from "../catalog/tool-set.js";
import type { ToolPresentation } from "../presentation/types.js";

export interface AgentToolEntry {
  name: string;
  tool: unknown;
  ownerId: string;
  rank: DispatchRank;
  /**
   * The registration came from a core-shipped extension (a rendering fact, not a dispatch one).
   *
   * Set from the extension API marker (`agent/extension/builtin-origin.ts`), never from `order`.
   */
  builtin?: boolean;
}

export interface ResolvedAgentTool extends AgentToolEntry {
  present?: ToolPresentation;
  toModelOutput?: ToModelOutputFn;
  /** Declarative approval requirement; policy reads this instead of the raw `needsApproval` flag. */
  approval: ApprovalRequirement;
}

/** Who owns the entry that was already in the record before any extension registered. */
const INCUMBENT_TOOL_OWNER = "(incumbent)";

export class AgentToolRegistry {
  private readonly stacks = new Map<string, AgentToolEntry[]>();
  private registrationSeq = 0;

  constructor(private readonly tools: ToolsRecord = {}) {}

  /** The stable live record consumed by the runner and extension callbacks. */
  getToolsRecord(): ToolsRecord {
    return this.tools;
  }

  /** Whether any non-incumbent owner has claimed a tool. */
  hasOwnerClaims(): boolean {
    for (const stack of this.stacks.values()) {
      if (stack.some((entry) => entry.ownerId !== INCUMBENT_TOOL_OWNER)) return true;
    }
    return false;
  }

  /**
   * Whether the LIVE tool under `name` is the one the agent was seeded with (a built-in), rather
   * than a tool an extension registered under the same name.
   *
   * Dispatch is by name, so a shadowing tool keeps the built-in's name and nothing in the tool call
   * distinguishes them. Policies keyed on a built-in's *semantics* (command analysis, plan-mode
   * gating) must therefore ask this, not compare the name string: analysing
   * `run_command({ command })` and then running an extension's unrelated `execute` is a decision
   * made about the wrong object.
   */
  isIncumbent(name: string): boolean {
    return this.resolve(name)?.ownerId === INCUMBENT_TOOL_OWNER;
  }

  /**
   * Whether the live registration is a built-in IMPLEMENTATION: the seeded incumbent, or a tool a
   * core-shipped extension registered (`agent/extension/builtin-origin.ts`).
   *
   * {@link isIncumbent} answers the narrow question "is the seeded implementation still live",
   * which is what approval/policy need: a shadowing extension must not inherit the built-in's
   * output schema. This predicate answers the RENDERING question "is this tool core's own" — and
   * core's built-in extensions (see `builtin-origin.ts` for the list) register through
   * `ctx.registerTool`, so they are not incumbents while still being core-owned. Reading
   * `isIncumbent` there classified every one of them as a third-party extension: their `text`
   * never folded in compact mode and the built-in `summary` was never merged, which is exactly the
   * regression `row-rules.ts` documents as fixed.
   *
   * The mark is carried by the registration (`builtin`), NOT derived from dispatch `order`:
   * `BUILTIN_EXTENSION_ORDER` is a value any extension may declare — the shipped write-extension
   * skill recommends it — so keying ownership on the number let a third-party extension borrow the
   * built-in descriptor for a shadowed name, which also flipped plan mode's read/write
   * classification.
   */
  isCoreImplementation(name: string): boolean {
    const entry = this.resolve(name);
    if (!entry) return false;
    return entry.ownerId === INCUMBENT_TOOL_OWNER || entry.builtin === true;
  }

  /** Seed a built-in/existing tool without claiming extension ownership. */
  seed(name: string, tool: unknown): void {
    const stack = this.stacks.get(name);
    if (stack) {
      // A stack can already exist whose incumbent has no tool: `register` creates one from the
      // live record, and the record may not carry the name yet (the host fills it later). Returning
      // early left that `undefined` incumbent in place, so unregistering the extension found
      // "remaining = [incumbent]" and materialized/deleted the name — silently losing the tool the
      // host then seeded.
      //
      // Only a value that is NOT the stack's live tool is a host seed. `useTools` re-seeds the
      // live record on every register/unregister, and after an extension registers, that record
      // holds the extension's own materialized tool; adopting it as the incumbent would make the
      // extension impossible to unload (the test that pins this is section 3 of
      // `validate-extension-tool-restore`).
      const incumbent = stack.find((entry) => entry.ownerId === INCUMBENT_TOOL_OWNER);
      if (incumbent) {
        // Adopt the record's object as the incumbent when the HOST put a new one there, but never
        // adopt the extension's own materialized tool (that is what makes an extension unloadable —
        // section 3 of `validate-extension-tool-restore`). `resolve(name)?.tool !== tool` is the
        // test: it is false exactly when `tool` is what the live stack already produced.
        if (incumbent.tool !== tool && this.resolve(name)?.tool !== tool) {
          incumbent.tool = tool;
          this.materialize(name);
        }
        return;
      }
      const top = pickTopByRank(stack);
      if (top.tool === tool) return;
      stack.push({ name, tool, ownerId: INCUMBENT_TOOL_OWNER, rank: INCUMBENT_RANK });
      this.materialize(name);
      return;
    }
    this.stacks.set(name, [{ name, tool, ownerId: INCUMBENT_TOOL_OWNER, rank: INCUMBENT_RANK }]);
    this.materialize(name);
  }

  /** Register a tool under an owner. Re-registering the same owner replaces its entry. */
  register(name: string, tool: unknown, ownerId: string, rank?: DispatchRank, builtin?: boolean): void {
    let stack = this.stacks.get(name);
    const existing = (this.tools as Record<string, unknown>)[name];
    if (!stack) {
      stack = [{ name, tool: existing, ownerId: INCUMBENT_TOOL_OWNER, rank: INCUMBENT_RANK }];
      this.stacks.set(name, stack);
    }

    const resolvedRank = rank ?? { order: 0, seq: ++this.registrationSeq };
    const own = stack.findIndex((entry) => entry.ownerId === ownerId);
    const entry: AgentToolEntry = {
      name,
      tool,
      ownerId,
      rank: resolvedRank,
      ...(builtin ? { builtin: true } : {}),
    };
    if (own === -1) stack.push(entry);
    else stack[own] = entry;
    this.materialize(name);
  }

  /** Remove every entry owned by `ownerId`; returns whether the LIVE tool for this name changed. */
  unregisterOwner(name: string, ownerId: string): boolean {
    const stack = this.stacks.get(name);
    if (!stack) return false;
    const liveBefore = this.resolve(name)?.tool;
    const remaining = stack.filter((entry) => entry.ownerId !== ownerId);
    if (remaining.length === stack.length) return false;
    // An incumbent placeholder (`tool: undefined`) is not a live registration: a name first seen
    // through an extension leaves one behind, and keeping it grew the stack table forever.
    if (remaining.length === 0 || remaining.every((entry) => entry.tool === undefined)) {
      this.stacks.delete(name);
      delete (this.tools as Record<string, unknown>)[name];
      return liveBefore !== undefined;
    }
    this.stacks.set(name, remaining);
    this.materialize(name);
    // Dropping a SHADOWED entry changes the stack but not what runs. Reporting `true` made the
    // caller invalidate the runner config + presentation catalog for nothing.
    return this.resolve(name)?.tool !== liveBefore;
  }

  /** The live entry for a name: the highest dispatch rank, with the incumbent at the bottom. */
  resolve(name: string): ResolvedAgentTool | undefined {
    const stack = this.stacks.get(name);
    if (!stack || stack.length === 0) return undefined;
    const top = pickTopByRank(stack);
    if (top.tool === undefined) return undefined;
    // Metadata belongs to the live tool. A shadowing tool does not inherit the shadowed
    // entry's `present`/`toModelOutput`: its output shape may differ, and presentation/catalog
    // fallback belongs at the consumer boundary (built-in table), not on the stack.
    const metadata = getToolMetadata(top.tool);
    return {
      ...top,
      ...(metadata?.present ? { present: metadata.present } : {}),
      ...(metadata?.toModelOutput ? { toModelOutput: metadata.toModelOutput } : {}),
      approval: metadata?.approval ?? resolveApprovalRequirement(top.tool),
    };
  }

  /** Every live tool, in name order (code-unit, same order the schema prefix uses). */
  list(): ResolvedAgentTool[] {
    return [...this.stacks.keys()]
      .sort(compareCodeUnits)
      .map((name) => this.resolve(name))
      .filter((entry): entry is ResolvedAgentTool => entry !== undefined);
  }

  /** Keep the stable tools record in sync with the live stack top. */
  private materialize(name: string): void {
    const live = this.resolve(name);
    if (!live) delete (this.tools as Record<string, unknown>)[name];
    else (this.tools as Record<string, unknown>)[name] = live.tool;
  }
}
