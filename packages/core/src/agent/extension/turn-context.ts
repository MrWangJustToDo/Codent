/**
 * Extension turn-context: the per-turn `<ctx kind="ext:…">` sections, the providers behind them, and
 * the "this extension is disabled" notices that replace them.
 *
 * Split out of `ExtensionRunner` because it is a self-contained lifecycle of its own:
 *
 *   - **providers** are registered/unregistered by activation (rank-ordered, one per extension);
 *   - **collection** runs once per turn and is per-producer isolated — one failing section costs
 *     that section, not the turn;
 *   - **notices** are captured at DISABLE time (the provider is unsubscribed moments later) and
 *     injected every turn afterwards, so the model keeps knowing the extension's tools are gone.
 *
 * The section kind is `ext:<extensionId>[:<sectionName>]`. The prefix keeps extension kinds out of
 * the core catalog's namespace: an extension whose id happened to be `current_date` used to publish
 * the *same* admission slot as the core date section, so the two replaced one another every turn and
 * one producer silently never persisted.
 */

import { truncateToUtf8Bytes, utf8ByteLength } from "../../utils/bytes.js";
import { errorMessage } from "../../utils/errors.js";
import { sortByDispatchRank } from "../dispatch-order.js";

import { EXTENSION_CALLBACK_TIMEOUT_MS, normalizeCallbackTimeout, withCallbackTimeout } from "./callback-timeout.js";
import { isExtensionId } from "./extension-id.js";

import type { DispatchRank } from "../dispatch-order.js";
import type {
  BeforeAgentStartEvent,
  ExtensionContext,
  ExtensionContextProvider,
  ExtensionContextSectionProvider,
  ExtensionPromptAppends,
  ExtensionTurnContextSection,
} from "./types.js";

/** Allowed section names — interpolated into `<ctx kind="id:name">`, whose recovery splits on space. */
const SECTION_NAME_RE = /^[A-Za-z][A-Za-z0-9._-]*$/;
const EXTENSION_KIND_PREFIX = "ext:";
/**
 * Uniform byte budget for one extension section / disabled notice. A misbehaving or remote-backed
 * extension (MCP instructions, etc.) could otherwise inject unbounded content into every turn and
 * the persisted session; hooks and skills already bound their own contributions.
 */
const MAX_EXTENSION_SECTION_BYTES = 32_768;

const EXTENSION_SECTION_TRUNCATION_MARKER = "\n[... truncated]";

/** Trim and bound one section body to the shared byte budget (marker counted in the budget). */
export function boundSectionContent(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length === 0) return "";
  // Already within the full budget (including an already-appended marker): idempotent.
  if (utf8ByteLength(trimmed) <= MAX_EXTENSION_SECTION_BYTES) return trimmed;
  // Marker is ASCII, so its length is its UTF-8 byte cost.
  const contentBudget = MAX_EXTENSION_SECTION_BYTES - EXTENSION_SECTION_TRUNCATION_MARKER.length;
  const { text: kept } = truncateToUtf8Bytes(trimmed, contentBudget);
  return `${kept}${EXTENSION_SECTION_TRUNCATION_MARKER}`;
}

/**
 * The `<ctx kind>` an extension section is admitted under.
 *
 * Exported because the controller that STRIPS a disabled extension's sections from a mid-turn
 * snapshot has to recompute the same id. It used to spell `ext:${extensionId}` itself, so changing
 * the prefix or separator would silently stop matching — the snapshot kept telling the model to
 * call tools that had just disappeared.
 */
export function extensionSectionKind(extensionId: string, name?: string): string {
  return name ? `${EXTENSION_KIND_PREFIX}${extensionId}:${name}` : `${EXTENSION_KIND_PREFIX}${extensionId}`;
}

export interface ExtensionTurnContextDeps {
  /** Live session id, read per turn (a resumed session must not carry the previous one). */
  getSessionId: () => string | null;
  /** The live context of an extension (undefined once disabled). */
  getContext: (extensionId: string) => ExtensionContext | undefined;
  /** Interceptable, ordered `before_agent_start` emission. */
  emitBeforeAgentStart: (event: BeforeAgentStartEvent) => Promise<void>;
  /** Producer failures converge on `agent:extension-error` (never a bare console write). */
  reportFailure: (extensionId: string, phase: "turn-context" | "disable-notice", error: string) => void;
  log: (level: "warn", extensionId: string, message: string) => void;
  /** A hook-level failure that belongs to no extension (its `hook` is not an extension id). */
  logLifecycle: (level: "warn", hook: string, message: string) => void;
  /** Bound for one callback; defaults to {@link EXTENSION_CALLBACK_TIMEOUT_MS}. */
  callbackTimeoutMs?: number;
}

export type DisabledNoticeProducer = () => string | undefined | Promise<string | undefined>;

export interface PendingSectionNotice {
  name: string;
  label: string;
  produce: DisabledNoticeProducer | undefined;
  timeoutMs: number | undefined;
}

/**
 * Disabled-content accessors/producers captured BEFORE teardown unsubscribes the provider.
 *
 * The property reads happen synchronously (guarded, because extensions are arbitrary JS); the
 * producers themselves run after teardown and are bounded individually.
 */
export interface DisabledNoticeSnapshot {
  customProducer: DisabledNoticeProducer | undefined;
  providerTimeoutMs: number | undefined;
  pendingSectionNotices: PendingSectionNotice[];
  disabledSections: Map<string, ExtensionContextSectionProvider> | undefined;
}

export interface DisabledNoticeCapture {
  custom: string | undefined;
  sectionNotices: Array<[string, string]>;
}

export class ExtensionTurnContext {
  private readonly providers = new Map<
    string,
    { provider: ExtensionContextProvider; rank: DispatchRank; token: symbol }
  >();
  /**
   * Persistent lifecycle notices keyed by extension id.
   *
   * A disable writes the disabled notice here; a re-enable writes an "enabled again" notice under
   * the SAME kind, so the new block supersedes the old one (admission is per-kind and stateless).
   * Without the retraction an extension with no base `content` (memory, jobs) stayed "disabled" in
   * the model window forever, because only a newly produced section could supersede its old block.
   */
  private readonly statusNotices = new Map<string, string>();
  /** Notices for named sections, keyed by the section kind and stamped with its owner. */
  private readonly sectionNotices = new Map<string, { extensionId: string; content: string }>();
  /** Providers already warned about a bad/duplicate section name (one row, not one per turn). */
  private readonly warnedProviders = new WeakSet<object>();

  constructor(private readonly deps: ExtensionTurnContextDeps) {}

  // ==========================================================================
  // Providers
  // ==========================================================================

  /** Register one extension's provider; the disposer is token-checked. */
  register(extensionId: string, provider: ExtensionContextProvider, rank: DispatchRank): () => void {
    const previous = this.providers.get(extensionId);
    if (previous !== undefined && previous.provider !== provider) {
      // One provider per extension — a second registration REPLACES the first, unlike commands
      // (warned) and duplicate section names (warned). Composing two providers used to lose one
      // with no diagnostic at all.
      this.deps.log("warn", extensionId, "context provider re-registered — the earlier provider is replaced");
    }
    // Token identity, not the provider function: registering the SAME function twice must leave the
    // first disposer unable to remove the second registration, and must keep the ledger in sync.
    const token = Symbol(extensionId);
    this.providers.set(extensionId, { provider, rank, token });
    return () => {
      const current = this.providers.get(extensionId);
      if (current?.token === token) this.providers.delete(extensionId);
    };
  }

  hasProvider(extensionId: string): boolean {
    return this.providers.has(extensionId);
  }

  /** The registered provider (the disable path reads `disabledContent` from it before teardown). */
  providerOf(extensionId: string): ExtensionContextProvider | undefined {
    return this.providers.get(extensionId)?.provider;
  }

  // ==========================================================================
  // Collection (once per turn)
  // ==========================================================================

  /**
   * Emit `before_agent_start` (interceptors observe the prompt; they cannot append context), then run
   * the registered providers.
   *
   * Each enabled extension with content becomes its own section (kind = id), ordered by declared
   * dispatch order so the sequence is declarable rather than load-determined. A throwing producer is
   * contained to its own section.
   */
  async collect(prompt: string, agentId: string): Promise<ExtensionPromptAppends> {
    const sessionId = this.deps.getSessionId();
    // A hung interceptor must not hang the turn: the emission is awaited (a handler that warms an
    // index has to finish before the first model call), so it needs the same bound every other
    // extension callback has. The failure is logged, not attributed to one extension — the timeout
    // cannot say which handler never settled.
    try {
      await this.bound(
        this.deps.emitBeforeAgentStart({
          type: "before_agent_start",
          payload: { prompt, agentId, ...(sessionId ? { sessionId } : {}) },
          defaultReturn: undefined,
        }),
        "before_agent_start"
      );
    } catch (err) {
      this.deps.logLifecycle("warn", "before_agent_start", errorMessage(err));
    }

    const turnContextSections: ExtensionTurnContextSection[] = [];
    const ordered = sortByDispatchRank(Array.from(this.providers, ([id, entry]) => ({ id, ...entry })));
    for (const { id, provider, token } of ordered) {
      // The provider snapshot was taken before the loop; an `await` above (another provider's
      // content) gives a concurrent disable time to run. Calling the producer with no context made
      // it throw and reported a phantom `agent:extension-error` on every turn until it was removed.
      const ctx = this.deps.getContext(id);
      const isCurrentProvider = (): boolean => this.providers.get(id)?.token === token;
      if (!ctx || !isCurrentProvider()) continue;
      try {
        const value = await this.bound(
          Promise.resolve(provider.content?.(ctx)),
          `extension "${id}" context`,
          provider.timeoutMs
        );
        // The producer may have awaited; a disable / replacement during that await must not let
        // its result land under the stale kind. Read the context again rather than trusting the
        // pre-await snapshot.
        if (this.deps.getContext(id) !== ctx || !isCurrentProvider()) continue;
        if (typeof value === "string") {
          if (value.trim()) {
            turnContextSections.push({ id: this.sectionKind(id), content: boundSectionContent(value) });
          }
        } else if (value !== undefined && value !== null) {
          this.deps.reportFailure(id, "turn-context", `context provider: expected a string, got ${typeof value}`);
        }
      } catch (err) {
        this.deps.reportFailure(id, "turn-context", errorMessage(err));
      }

      // Named sections: each is its own `<ctx kind="<id>:<name>">` block, so a change in one never
      // re-injects another. Normalization is inside the per-provider containment: `sections` is
      // runtime data from arbitrary JS, and a malformed entry used to throw out of `collect()` and
      // drop EVERY extension's sections for the turn (silently, with no `agent:extension-error`).
      if (this.deps.getContext(id) !== ctx || !isCurrentProvider()) continue;
      let named: Map<string, ExtensionContextSectionProvider>;
      try {
        named = this.normalizeSections(provider, id);
      } catch (err) {
        this.deps.reportFailure(id, "turn-context", `sections: ${errorMessage(err)}`);
        continue;
      }
      for (const [name, section] of named) {
        if (this.deps.getContext(id) !== ctx || !isCurrentProvider()) break;
        try {
          const body = await this.bound(
            Promise.resolve(section.content?.(ctx)),
            `extension "${id}" section "${name}"`,
            section.timeoutMs ?? provider.timeoutMs
          );
          if (this.deps.getContext(id) !== ctx || !isCurrentProvider()) break;
          if (typeof body === "string") {
            if (body.trim()) {
              turnContextSections.push({ id: this.sectionKind(id, name), content: boundSectionContent(body) });
            }
          } else if (body !== undefined && body !== null) {
            this.deps.reportFailure(id, "turn-context", `section "${name}": expected a string, got ${typeof body}`);
          }
        } catch (err) {
          this.deps.reportFailure(id, "turn-context", `section "${name}": ${errorMessage(err)}`);
        }
      }
    }

    // Disabled extensions speak under the same tag so the model knows their tools are gone
    // (symmetric to the enable-side section). Their providers were unsubscribed at disable, so an
    // id normally appears in only one loop; a lifecycle notice is skipped when the enabled
    // provider already produced that exact kind this turn (the real content wins).
    for (const [extensionId, notice] of this.statusNotices) {
      const kind = this.sectionKind(extensionId);
      if (!notice.trim() || turnContextSections.some((section) => section.id === kind)) continue;
      // Notices are bounded when stored (`setDisabledNotice`); re-truncating here would cut the
      // stored truncation marker a second time.
      turnContextSections.push({ id: kind, content: notice.trim() });
    }
    for (const [id, notice] of this.sectionNotices) {
      if (!notice.content.trim() || turnContextSections.some((section) => section.id === id)) continue;
      turnContextSections.push({ id, content: notice.content.trim() });
    }

    return { turnContextSections };
  }

  // ==========================================================================
  // Disabled notices
  // ==========================================================================

  /**
   * Read the provider + named-section disabled-content accessors while they are still registered.
   * All property reads are guarded: `disabledContent` / `timeoutMs` / `sections` come from arbitrary
   * JS and a throwing getter must not reject the disable before teardown.
   */
  snapshotDisabledNotices(extensionId: string): DisabledNoticeSnapshot {
    const provider = this.providerOf(extensionId);
    const ctxForDisable = this.deps.getContext(extensionId);
    let customProducer: DisabledNoticeProducer | undefined;
    let providerTimeoutMs: number | undefined;
    try {
      const produce = provider?.disabledContent;
      if (produce) customProducer = () => produce(ctxForDisable);
      providerTimeoutMs = provider?.timeoutMs;
    } catch (error) {
      this.deps.reportFailure(extensionId, "disable-notice", `context provider: ${errorMessage(error)}`);
    }
    let disabledSections: Map<string, ExtensionContextSectionProvider> | undefined;
    try {
      disabledSections = provider ? this.normalizeSections(provider, extensionId) : undefined;
    } catch (error) {
      this.deps.reportFailure(extensionId, "turn-context", `sections: ${errorMessage(error)}`);
    }
    // Every normalized section name is kept in the snapshot — even one without `disabledContent` —
    // so the ENABLE retraction covers a section that produced content before the disable.
    const pendingSectionNotices: PendingSectionNotice[] = [];
    for (const section of disabledSections?.values() ?? []) {
      let produce: DisabledNoticeProducer | undefined;
      let timeoutMs: number | undefined;
      let declared = false;
      try {
        // A named section with `disabledContent` announces its custom notice (an empty string opts
        // out); one WITHOUT it still gets a default retraction, otherwise the old
        // `<ctx kind="ext:id:name">` block stays on the model wire forever after disable (base
        // notice uses a different kind and does not supersede it).
        const disabledContent = section.disabledContent;
        if (disabledContent) {
          declared = true;
          produce = () => disabledContent(ctxForDisable);
        }
        timeoutMs = section.timeoutMs ?? providerTimeoutMs;
      } catch (error) {
        this.deps.reportFailure(extensionId, "disable-notice", `section "${section.name}": ${errorMessage(error)}`);
        continue;
      }
      if (!declared) {
        produce = () =>
          `The "${section.name}" section of extension "${extensionId}" is disabled; ignore its earlier content.`;
      }
      pendingSectionNotices.push({
        name: section.name,
        label: `section "${section.name}"`,
        produce,
        timeoutMs,
      });
    }
    return { customProducer, providerTimeoutMs, pendingSectionNotices, disabledSections };
  }

  /** Run the snapshotted notice producers concurrently, bounded per producer. */
  async captureDisabledNotices(extensionId: string, snapshot: DisabledNoticeSnapshot): Promise<DisabledNoticeCapture> {
    const [custom, harvested] = await Promise.all([
      this.captureDisabledNotice(extensionId, "context provider", snapshot.customProducer, snapshot.providerTimeoutMs),
      Promise.all(
        snapshot.pendingSectionNotices.map(async (pending) => {
          const body = await this.captureDisabledNotice(extensionId, pending.label, pending.produce, pending.timeoutMs);
          // Empty / whitespace-only output opts the named section's notice out.
          return body && body.trim() ? ([pending.name, body.trim()] as [string, string]) : undefined;
        })
      ),
    ]);
    const sectionNotices: Array<[string, string]> = [];
    for (const entry of harvested) if (entry) sectionNotices.push(entry);
    return { custom, sectionNotices };
  }

  /** Apply captured notices: the generic notice is the fallback, custom wording replaces it. */
  applyDisabledNotices(
    extensionId: string,
    genericNotice: string,
    custom: string | undefined,
    sectionNotices: ReadonlyArray<readonly [string, string]>
  ): void {
    // Documented contract (validate:extension-disable-notice): an empty/whitespace-only custom body
    // opts out entirely — `setDisabledNotice("")` deletes the generic notice too.
    const notice = custom === undefined ? genericNotice : custom.trim();
    if (notice !== genericNotice) this.setDisabledNotice(extensionId, notice);
    for (const [name, body] of sectionNotices) this.setSectionNotice(extensionId, name, body);
  }

  /**
   * Capture a disabled notice without letting a failing producer block the disable.
   *
   * A broken extension is the one that most needs disabling, so its own notice producer must not be
   * able to reject `setEnabled` and leave it active with no rollback. The failure is reported and the
   * caller's generic notice is used instead.
   */
  async captureDisabledNotice(
    extensionId: string,
    source: string,
    produce: (() => Promise<string | undefined> | string | undefined) | undefined,
    timeoutMs?: number
  ): Promise<string | undefined> {
    if (!produce) return undefined;
    try {
      // Bounded, and awaited AFTER the lease is revoked (see `applyEnabled`): a producer that never
      // settles can therefore only cost this extension's own notice, never the ability to disable
      // it. The lifecycle toggle guard stays held for the wait, so the bound is what keeps it usable.
      //
      // `timeoutMs === 0` means "no wall-clock bound" for per-turn CONTENT (a producer bounded by
      // the run signal). It must NOT carry into the disable path: an unbounded wait there is the
      // un-disableable state described above. Fall back to the callback timeout instead — `bound()`
      // treats `undefined` as the runner default.
      const value = await this.bound(
        Promise.resolve(produce()),
        `extension "${extensionId}" disabled notice`,
        timeoutMs === 0 ? undefined : timeoutMs
      );
      // Extensions are arbitrary JS: a number/object/boolean would otherwise reach `.trim()` in the
      // caller AFTER teardown and reject `setEnabled` with the extension already disabled. Validate
      // here, where every disable path shares the conversion.
      if (value === undefined || value === null) return undefined;
      if (typeof value !== "string") {
        this.deps.reportFailure(
          extensionId,
          "disable-notice",
          `${source}: expected a string from disabledContent, got ${typeof value}`
        );
        return undefined;
      }
      return value;
    } catch (err) {
      // One report, not two: `reportFailure` already emits `agent:extension-error`, which the log
      // bridge writes as a row. Logging here as well produced a duplicate line for one failure.
      this.deps.reportFailure(extensionId, "disable-notice", errorMessage(err));
      return undefined;
    }
  }

  /** Store (or, with an empty string, opt out of) the extension's disabled notice. */
  setDisabledNotice(extensionId: string, notice: string): void {
    // The DISABLE path is the only writer that used to skip the id grammar check (load and enable
    // both refuse an invalid id). Writing one anyway puts a `<ctx kind="ext:<bad id>">` into the
    // session that the notice parser cannot recover — so the notice is dropped, the disable is not.
    if (!isExtensionId(extensionId)) return;
    const trimmed = boundSectionContent(notice);
    if (trimmed) {
      this.statusNotices.set(extensionId, trimmed);
      this.disabledNoticeIds.add(extensionId);
    } else {
      this.statusNotices.delete(extensionId);
      this.disabledNoticeIds.delete(extensionId);
    }
  }

  /**
   * Store the "enabled again" retraction.
   *
   * `sectionNames` are the named sections that were announced at disable time: each gets a neutral
   * body under its own kind, so a section that does not produce content immediately is still
   * retracted (the model reads "ignore the earlier disabled notice" instead of a stale "the
   * extension is gone").
   */
  setEnabledNotice(extensionId: string, notice: string, sectionNames: readonly string[] = []): void {
    if (!isExtensionId(extensionId)) return;
    const trimmed = boundSectionContent(notice);
    if (trimmed) this.statusNotices.set(extensionId, trimmed);
    this.disabledNoticeIds.delete(extensionId);
    for (const name of sectionNames) {
      const key = this.sectionKind(extensionId, name);
      this.sectionNotices.set(key, {
        extensionId,
        content: `The "${name}" section of extension "${extensionId}" is enabled again; ignore its earlier disabled notice.`,
      });
      this.disabledSectionOwners.get(extensionId)?.delete(name);
    }
  }

  /** Store one named section's disabled notice (body is trimmed; empty is ignored). */
  setSectionNotice(extensionId: string, sectionName: string, content: string): void {
    // The last write path into `<ctx kind="ext:…">`, and the only one that could compose an
    // unparseable kind: both halves become part of the envelope. Depth in front of
    // `normalizeSections` (the producer-side validation) rather than a second source of it.
    if (!isExtensionId(extensionId) || !SECTION_NAME_RE.test(sectionName)) return;
    const trimmed = boundSectionContent(content);
    if (!trimmed) return;
    this.sectionNotices.set(this.sectionKind(extensionId, sectionName), { extensionId, content: trimmed });
    let names = this.disabledSectionOwners.get(extensionId);
    if (!names) {
      names = new Set();
      this.disabledSectionOwners.set(extensionId, names);
    }
    names.add(sectionName);
  }

  private disabledNoticeIds = new Set<string>();
  private disabledSectionOwners = new Map<string, Set<string>>();

  /** Whether any disabled notice (base status or named section) is stored for this extension. */
  hasDisabledNotice(extensionId: string): boolean {
    return this.disabledNoticeIds.has(extensionId) || (this.disabledSectionOwners.get(extensionId)?.size ?? 0) > 0;
  }

  /** Drop every notice belonging to one extension (re-enable / duplicate replacement). */
  clearNotices(extensionId: string): void {
    this.statusNotices.delete(extensionId);
    this.disabledNoticeIds.delete(extensionId);
    this.disabledSectionOwners.delete(extensionId);
    for (const [key, entry] of this.sectionNotices) {
      if (entry.extensionId === extensionId) this.sectionNotices.delete(key);
    }
  }

  /** Drop every lifecycle notice (session switch), keeping registered providers intact. */
  clearAllNotices(): void {
    this.statusNotices.clear();
    this.sectionNotices.clear();
    this.disabledNoticeIds.clear();
    this.disabledSectionOwners.clear();
  }

  /** Full teardown (provider registrations included). */
  clear(): void {
    this.providers.clear();
    this.statusNotices.clear();
    this.sectionNotices.clear();
    this.disabledNoticeIds.clear();
    this.disabledSectionOwners.clear();
  }

  // ==========================================================================
  // Section identity
  // ==========================================================================

  /**
   * Validate and dedupe a provider's named sections. One implementation for both the enable path
   * (`collect`) and the disable path: the disable path used to interpolate `section.name` verbatim,
   * so an invalid name produced a `<ctx kind="id:bad name>x">` shell whose identity recovery split on
   * whitespace, and a `>` in the name closed the tag early.
   */
  normalizeSections(
    provider: ExtensionContextProvider,
    extensionId: string
  ): Map<string, ExtensionContextSectionProvider> {
    const byName = new Map<string, ExtensionContextSectionProvider>();
    for (const section of provider.sections ?? []) {
      // Runtime shape validation: extensions are arbitrary JS, so a null/primitive entry or a
      // non-string name must be skipped per entry rather than aborting the whole collection.
      if (!section || typeof section.name !== "string" || !SECTION_NAME_RE.test(section.name)) {
        this.warnOnce(
          provider,
          extensionId,
          `invalid context section name "${String((section as { name?: unknown } | null)?.name)}" — skipped`
        );
        continue;
      }
      if (byName.has(section.name)) {
        this.warnOnce(provider, extensionId, `duplicate context section "${section.name}" — the last one wins`);
      }
      byName.set(section.name, section);
    }
    return byName;
  }

  /** One warning per provider, not one per turn (a duplicate name would otherwise log every turn). */
  private warnOnce(provider: object, extensionId: string, message: string): void {
    if (this.warnedProviders.has(provider)) return;
    this.warnedProviders.add(provider);
    this.deps.log("warn", extensionId, message);
  }

  private sectionKind(extensionId: string, name?: string): string {
    return extensionSectionKind(extensionId, name);
  }

  private callbackTimeoutMs(): number {
    return this.deps.callbackTimeoutMs ?? EXTENSION_CALLBACK_TIMEOUT_MS;
  }

  /**
   * Apply a provider's declared bound, or the runner default.
   *
   * `0` means "no wall-clock bound" and is deliberately explicit: a producer that runs a model
   * completion is already bounded by the run signal (`ctx.signal`), and a fixed wall clock turned a
   * legitimately slow completion into a per-turn `agent:extension-error`.
   */
  private bound<T>(promise: Promise<T>, label: string, timeoutMs?: number): Promise<T> {
    const budget = normalizeCallbackTimeout(timeoutMs);
    if (budget === 0) return promise;
    return withCallbackTimeout(promise, label, budget ?? this.callbackTimeoutMs());
  }
}
