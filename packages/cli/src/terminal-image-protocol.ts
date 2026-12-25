import { Transform, type TransformCallback } from "node:stream";
import { StringDecoder } from "node:string_decoder";

const ESC = "\u001b";
const ST = `${ESC}\\`;
const KITTY_RESPONSE_PREFIX = `${ESC}_Gi=`;
const ITERM_RESPONSE_PREFIX = `${ESC}]1337;Capabilities`;
const RESPONSE_BUFFER_LIMIT = 16_384;

export type TerminalImageProtocol = "kitty" | "iterm2" | null;
export type TerminalImagePreference = "auto" | "on" | "off";

interface TerminalInputSource {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  setRawMode?(mode: boolean): void;
  ref?(): unknown;
  unref?(): unknown;
}

interface PendingQuery {
  resolve: (response: string) => void;
  timer: NodeJS.Timeout;
}

/** A stdin transform that removes only replies to image capability queries. */
export class TerminalImageInputStream extends Transform {
  readonly isTTY: boolean;
  private bufferedInput = "";
  get columns(): number {
    return this.source.columns ?? 80;
  }

  get rows(): number {
    return this.source.rows ?? 24;
  }

  setRawMode(mode: boolean): this {
    this.source.setRawMode?.(mode);
    return this;
  }

  ref(): this {
    this.source.ref?.();
    return this;
  }

  unref(): this {
    this.source.unref?.();
    return this;
  }
  private decoder = new StringDecoder("utf8");
  private nextQueryId = 1;
  private readonly kittyQueries = new Map<number, PendingQuery>();
  private readonly knownKittyQueryIds = new Set<number>();
  private readonly kittyReplyGraceUntil = new Map<number, number>();
  private readonly kittyReplyGraceTimers = new Map<number, NodeJS.Timeout>();
  private itermQuery: PendingQuery | null = null;
  private itermQuerySent = false;
  private itermResponseExpected = false;
  private itermReplyGraceUntil = 0;
  private itermReplyGraceTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly source: TerminalInputSource,
    private readonly writeTerminal: (data: string) => void,
    private readonly timeoutMs = 250
  ) {
    super();
    this.isTTY = Boolean(source.isTTY);
  }

  resetNegotiation(): void {
    for (const [id, pending] of this.kittyQueries) {
      clearTimeout(pending.timer);
      pending.resolve("");
      this.kittyQueries.delete(id);
    }
    this.kittyQueries.clear();
    this.knownKittyQueryIds.clear();
    for (const timer of this.kittyReplyGraceTimers.values()) clearTimeout(timer);
    this.kittyReplyGraceTimers.clear();
    this.kittyReplyGraceUntil.clear();
    if (this.itermQuery) {
      clearTimeout(this.itermQuery.timer);
      this.itermQuery.resolve("");
      this.itermQuery = null;
    }
    this.itermQuerySent = false;
    this.itermResponseExpected = false;
    this.clearItermGrace();
    this.bufferedInput = "";
    this.decoder.end();
    this.decoder = new StringDecoder("utf8");
  }

  requestKitty(): Promise<boolean> {
    const id = this.nextQueryId++;
    this.knownKittyQueryIds.add(id);
    const response = this.waitForQuery(
      (resolve, timer) => this.kittyQueries.set(id, { resolve, timer }),
      () => {
        this.kittyQueries.delete(id);
        const deadline = Date.now() + this.timeoutMs * 2;
        this.kittyReplyGraceUntil.set(id, deadline);
        const graceTimer = setTimeout(() => {
          this.kittyReplyGraceUntil.delete(id);
          this.kittyReplyGraceTimers.delete(id);
          this.knownKittyQueryIds.delete(id);
          this.flushAllBufferedInput();
        }, this.timeoutMs * 2);
        this.kittyReplyGraceTimers.set(id, graceTimer);
      }
    );
    this.writeTerminal(`${ESC}_Ga=q,i=${id},f=24,s=1,v=1;AAAA${ST}`);
    return response.then((body) => body === "OK");
  }

  requestIterm2(): Promise<boolean> {
    if (this.itermQuerySent) return Promise.resolve(false);
    this.itermQuerySent = true;
    this.itermResponseExpected = true;
    const response = this.waitForQuery(
      (resolve, timer) => {
        this.itermQuery = { resolve, timer };
      },
      () => {
        this.itermQuery = null;
        const deadline = Date.now() + this.timeoutMs * 2;
        this.itermReplyGraceUntil = deadline;
        const graceTimer = setTimeout(() => {
          this.itermReplyGraceTimer = null;
          this.itermReplyGraceUntil = 0;
          this.itermResponseExpected = false;
          this.flushAllBufferedInput();
        }, this.timeoutMs * 2);
        this.itermReplyGraceTimer = graceTimer;
      }
    );
    this.writeTerminal(`${ESC}]1337;Capabilities${ST}`);
    return response.then((features) => features.includes("F"));
  }

  _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    this.bufferedInput += this.decoder.write(chunk);
    if (this.bufferedInput.length > RESPONSE_BUFFER_LIMIT) {
      const overflow = this.bufferedInput.slice(0, this.bufferedInput.length - RESPONSE_BUFFER_LIMIT);
      this.bufferedInput = this.bufferedInput.slice(-RESPONSE_BUFFER_LIMIT);
      this.push(overflow);
    }
    this.consumeCompleteReplies();
    const flushLength = this.safeInputLength();
    if (flushLength > 0) {
      this.push(this.bufferedInput.slice(0, flushLength));
      this.bufferedInput = this.bufferedInput.slice(flushLength);
    }
    callback();
  }

  _flush(callback: TransformCallback): void {
    this.bufferedInput += this.decoder.end();
    if (this.bufferedInput) this.push(this.bufferedInput);
    this.bufferedInput = "";
    callback();
  }

  private waitForQuery(
    register: (resolve: (body: string) => void, timer: NodeJS.Timeout) => void,
    onTimeout: () => void
  ): Promise<string> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        onTimeout();
        resolve("");
        this.flushBufferedInput();
      }, this.timeoutMs);
      register((body) => {
        clearTimeout(timer);
        resolve(body);
      }, timer);
    });
  }

  private flushBufferedInput(): void {
    if (!this.bufferedInput) return;
    const flushLength = this.safeInputLength();
    if (flushLength <= 0) return;
    this.push(this.bufferedInput.slice(0, flushLength));
    this.bufferedInput = this.bufferedInput.slice(flushLength);
  }

  private flushAllBufferedInput(): void {
    if (!this.bufferedInput) return;
    this.push(this.bufferedInput);
    this.bufferedInput = "";
  }

  private consumeCompleteReplies(): void {
    // eslint-disable-next-line no-control-regex -- terminal protocol replies use literal ESC and ST bytes.
    const kittyReply = /\u001b_Gi=(\d+);([^\u001b]*)\u001b\\/g;
    this.bufferedInput = this.bufferedInput.replace(kittyReply, (reply, idText: string, body: string) => {
      const id = Number(idText);
      if (!this.knownKittyQueryIds.has(id)) return reply;
      const pending = this.kittyQueries.get(id);
      this.knownKittyQueryIds.delete(id);
      this.kittyReplyGraceUntil.delete(id);
      const graceTimer = this.kittyReplyGraceTimers.get(id);
      if (graceTimer) clearTimeout(graceTimer);
      this.kittyReplyGraceTimers.delete(id);
      if (!pending) return "";
      this.kittyQueries.delete(id);
      pending.resolve(body);
      return "";
    });

    // eslint-disable-next-line no-control-regex -- iTerm2 capability replies are OSC sequences terminated by BEL or ST.
    const itermReply = /\u001b\]1337;Capabilities\s*=\s*([^\u0007\u001b]*)(?:\u0007|\u001b\\)/g;
    this.bufferedInput = this.bufferedInput.replace(itermReply, (reply, features: string) => {
      if (!this.itermReplyExpected()) return reply;
      const pending = this.itermQuery;
      this.itermResponseExpected = false;
      this.itermQuery = null;
      this.clearItermGrace();
      pending?.resolve(features);
      return "";
    });
  }

  private itermReplyExpected(): boolean {
    return this.itermResponseExpected && (this.itermQuery !== null || this.itermReplyGraceUntil > Date.now());
  }

  private clearItermGrace(): void {
    if (this.itermReplyGraceTimer) clearTimeout(this.itermReplyGraceTimer);
    this.itermReplyGraceTimer = null;
    this.itermReplyGraceUntil = 0;
  }

  private safeInputLength(): number {
    const kittyStart = this.bufferedInput.lastIndexOf(KITTY_RESPONSE_PREFIX);
    const itermStart = this.bufferedInput.lastIndexOf(ITERM_RESPONSE_PREFIX);
    const kittyIdText =
      kittyStart >= 0
        ? this.bufferedInput.slice(kittyStart + KITTY_RESPONSE_PREFIX.length).match(/^\d+/)?.[0]
        : undefined;
    const kittyPending =
      kittyIdText !== undefined &&
      this.knownKittyQueryIds.has(Number(kittyIdText)) &&
      (this.kittyQueries.has(Number(kittyIdText)) ||
        (this.kittyReplyGraceUntil.get(Number(kittyIdText)) ?? 0) > Date.now());
    const itermPending = this.itermReplyExpected() && itermStart >= 0;
    const pendingStart = Math.max(kittyPending ? kittyStart : -1, itermPending ? itermStart : -1);
    const terminator = pendingStart >= 0 ? this.bufferedInput.indexOf(ST, pendingStart) : -1;
    const bell = pendingStart >= 0 ? this.bufferedInput.indexOf("\u0007", pendingStart) : -1;
    if (pendingStart >= 0 && terminator < 0 && bell < 0) return pendingStart;
    if (this.itermReplyExpected() || this.knownKittyQueryIds.size > 0) {
      const partialStart = findPartialControlPrefix(this.bufferedInput, [KITTY_RESPONSE_PREFIX, ITERM_RESPONSE_PREFIX]);
      if (partialStart >= 0) return partialStart;
    }
    return this.bufferedInput.length;
  }
}

function findPartialControlPrefix(buffer: string, prefixes: readonly string[]): number {
  for (
    let index = Math.max(0, buffer.length - Math.max(...prefixes.map((prefix) => prefix.length)));
    index < buffer.length;
    index++
  ) {
    const suffix = buffer.slice(index);
    if (prefixes.some((prefix) => prefix.startsWith(suffix))) return index;
    // eslint-disable-next-line no-control-regex -- Kitty reply prefix contains a literal ESC byte.
    if (suffix.startsWith(KITTY_RESPONSE_PREFIX) && /^\u001b_Gi=\d*$/.test(suffix)) return index;
  }
  return -1;
}

export function isGhosttyTerminal(environment: NodeJS.ProcessEnv): boolean {
  return /^ghostty$/i.test(environment.TERM_PROGRAM ?? "") || /^xterm-ghostty(?:-|$)/i.test(environment.TERM ?? "");
}

function isKittyTerminal(environment: NodeJS.ProcessEnv): boolean {
  return (
    /^kitty$/i.test(environment.TERM_PROGRAM ?? "") ||
    /^xterm-kitty(?:-|$)/i.test(environment.TERM ?? "") ||
    Boolean(environment.KITTY_WINDOW_ID)
  );
}

function isIterm2Terminal(environment: NodeJS.ProcessEnv): boolean {
  return /^iTerm\.app$/i.test(environment.TERM_PROGRAM ?? "");
}

export function terminalImagePreference(environment: NodeJS.ProcessEnv): TerminalImagePreference {
  const value = environment.CODENT_TERMINAL_IMAGES?.trim().toLowerCase();
  if (!value || value === "auto") return "auto";
  if (value === "on" || value === "1" || value === "true") return "on";
  return "off";
}

function knownTerminalImageProtocol(environment: NodeJS.ProcessEnv): Exclude<TerminalImageProtocol, null> | null {
  if (
    environment.TMUX ||
    environment.STY ||
    environment.ZELLIJ ||
    environment.ZELLIJ_SESSION_NAME ||
    /^(?:screen|tmux)(?:-|$)/i.test(environment.TERM ?? "") ||
    /^(?:tmux|screen|zellij)$/i.test(environment.TERM_PROGRAM ?? "")
  ) {
    return null;
  }
  // An explicit terminal application wins over stale TERM/window-id hints from an outer shell.
  if (environment.TERM_PROGRAM) {
    if (/^(?:ghostty|kitty)$/i.test(environment.TERM_PROGRAM)) return "kitty";
    return isIterm2Terminal(environment) ? "iterm2" : null;
  }
  if (isGhosttyTerminal(environment) || isKittyTerminal(environment)) return "kitty";
  return null;
}

function selectedTerminalImageProtocol(environment: NodeJS.ProcessEnv): TerminalImageProtocol {
  const preference = terminalImagePreference(environment);
  if (preference === "off") return null;
  const protocol = knownTerminalImageProtocol(environment);
  if (preference === "auto") {
    // Auto must neither wrap stdin nor trust the identity of a remote shell's outer terminal.
    // iTerm2 remains opt-in until query/grace draining across editor handoff is supported.
    const remote =
      environment.SSH_CONNECTION || environment.SSH_CLIENT || environment.SSH_TTY || environment.MOSH_CONNECTION;
    if (remote || protocol !== "kitty") return null;
  }
  return protocol;
}

export function requiresTerminalImageInputFiltering(environment: NodeJS.ProcessEnv): boolean {
  return selectedTerminalImageProtocol(environment) === "iterm2";
}

export async function negotiateTerminalImageProtocol(input: {
  stream: TerminalImageInputStream;
  isTty: boolean;
  screenReader: boolean;
  environment: NodeJS.ProcessEnv;
}): Promise<TerminalImageProtocol> {
  const { stream, isTty, screenReader, environment } = input;
  if (!isTty || screenReader) return null;

  // Both probing and input routing use the same policy. Auto only selects the query-free path.
  const knownProtocol = selectedTerminalImageProtocol(environment);
  if (!knownProtocol) return null;

  // Ghostty implements the Kitty graphics protocol. Its live stdin must remain the renderer's native
  // TTY stream, so select Kitty from the terminal identity without sending a query reply that would
  // need to be filtered out of the renderer's direct input.
  if (knownProtocol === "kitty") return "kitty";

  if (await stream.requestIterm2()) return "iterm2";
  return null;
}
