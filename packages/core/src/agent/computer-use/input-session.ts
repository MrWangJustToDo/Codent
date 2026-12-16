/** Device-wide ordering and extension-owned held input; no desktop event may race another call. */
import type { CoreEnvComputer, CoreEnvMouseButton } from "../../env";

export interface HeldInput {
  keys: string[];
  buttons: CoreEnvMouseButton[];
}

/** Best-effort release must preserve the original failure/abort, and attempt every release. */
export async function releaseHeld(computer: CoreEnvComputer, held: HeldInput): Promise<void> {
  for (const button of [...held.buttons].reverse()) {
    try {
      await computer.mouseUp(button);
    } catch {
      // Continue releasing the remaining inputs.
    }
  }
  for (const key of [...held.keys].reverse()) {
    try {
      await computer.keyUp(key);
    } catch {
      // Continue releasing the remaining inputs.
    }
  }
  held.buttons.length = 0;
  held.keys.length = 0;
}

interface DeviceQueue {
  tail: Promise<unknown>;
  owner?: ComputerInputSession;
}

const queues = new WeakMap<CoreEnvComputer, DeviceQueue>();

/** A queued cancellation returns promptly, but never lets the next operation overtake a live one. */
function enqueue<T>(queue: DeviceQueue, operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const task = queue.tail.then(() => {
    signal?.throwIfAborted();
    return operation();
  });
  queue.tail = task.catch(() => {});
  if (!signal) return task;
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    task.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/** One incarnation owns its input; a different session cannot inherit its unfinished gesture. */
export class ComputerInputSession {
  readonly held: HeldInput = { keys: [], buttons: [] };
  private readonly lifetime = new AbortController();
  private readonly queue: DeviceQueue;
  private unbindAbort?: () => void;
  private heldSignal?: AbortSignal;
  private modelTurn?: { failed: boolean };

  /** Only a real model iteration resets this guard, never an approval continuation or tool retry. */
  beginModelTurn(): void {
    this.modelTurn = { failed: false };
  }

  constructor(private readonly computer: CoreEnvComputer) {
    let queue = queues.get(computer);
    if (!queue) {
      queue = { tail: Promise.resolve() };
      queues.set(computer, queue);
    }
    this.queue = queue;
  }

  run<T>(
    operation: (signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    kind: "action" | "screenshot" = "action"
  ): Promise<T> {
    // Capture identity at admission: an old queued call cannot poison a later model decision.
    // Standalone driver harnesses without a model iteration have no implicit turn to latch.
    const turn = this.modelTurn;
    const combined = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    return enqueue(
      this.queue,
      async () => {
        // Checked under the device lock, not when enqueued: earlier parallel calls may still fail.
        // Looking remains available after a failure so the next decision can inspect the desktop.
        if (kind === "action" && turn?.failed) {
          throw new Error(
            "Not executed: an earlier computer action in this model turn failed. Inspect the screen and decide again."
          );
        }
        if (this.queue.owner && this.queue.owner !== this) await this.queue.owner.release();
        if (this.heldSignal?.aborted) await this.release();
        this.queue.owner = this;
        this.unbindAbort?.();
        this.unbindAbort = undefined;
        try {
          combined.throwIfAborted();
          const result = await operation(combined);
          combined.throwIfAborted();
          if (this.held.buttons.length || this.held.keys.length) {
            // A successful mouse_down can outlive its call, but not the caller's cancellation.
            const unbind = () => combined.removeEventListener("abort", abort);
            const abort = () => {
              void enqueue(this.queue, async () => {
                if (this.unbindAbort === unbind) await this.release();
              });
            };
            combined.addEventListener("abort", abort, { once: true });
            this.unbindAbort = unbind;
            this.heldSignal = combined;
          } else if (this.queue.owner === this) {
            this.queue.owner = undefined;
          }
          return result;
        } catch (error) {
          if (kind === "action" && turn) turn.failed = true;
          await this.release();
          throw error;
        }
      },
      combined
    );
  }

  private async release(): Promise<void> {
    this.unbindAbort?.();
    this.unbindAbort = undefined;
    this.heldSignal = undefined;
    await releaseHeld(this.computer, this.held);
    if (this.queue.owner === this) this.queue.owner = undefined;
  }

  /** Abort active/queued work first, then release only this incarnation's input under the lock. */
  async dispose(): Promise<void> {
    this.lifetime.abort();
    await enqueue(this.queue, () => this.release());
  }
}
