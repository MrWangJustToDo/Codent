/**
 * Owns host-side frame callbacks for one renderer mount. Unmount can finish a queued frame
 * asynchronously, so revoke its lease before handing the terminal to an editor or the shell.
 */
export class TerminalRenderLease {
  private generation = 0;

  /** Bind a mount's onRender callback; isCurrent also guards its asynchronous completions. */
  bind(onRender: (isCurrent: () => boolean) => void): () => void {
    const generation = ++this.generation;
    const isCurrent = () => generation === this.generation;
    return () => {
      if (isCurrent()) onRender(isCurrent);
    };
  }

  /** Invalidate queued callbacks and pending completions before unmount starts. */
  release(): void {
    this.generation += 1;
  }
}
