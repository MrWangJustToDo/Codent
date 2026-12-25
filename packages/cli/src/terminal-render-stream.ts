/**
 * Observe renderer-owned stdout writes, including its delayed scrollback rebuilds (which do not
 * invoke Ink's onRender). Native image writes bypass this stream to avoid recursive refreshes.
 */
export function createTerminalRenderStream(stdout: NodeJS.WriteStream, onInvalidate: () => void): NodeJS.WriteStream {
  let pending = false;
  const write: NodeJS.WriteStream["write"] = (chunk, ...args: unknown[]) => {
    const result = Reflect.apply(stdout.write, stdout, [chunk, ...args]) as boolean;
    const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    // Scrolls and screen/history resets invalidate terminal-owned placement even if Yoga's
    // geometry and the app's image revision did not change. Plain cursor/style updates do not.
    // eslint-disable-next-line no-control-regex -- detect terminal scroll/reset control sequences.
    if (!pending && /\n|\x1b\[[\d;?]*[STLMJ]|\x1bc|\x1b\[\?1049[hl]/.test(text)) {
      pending = true;
      queueMicrotask(() => {
        pending = false;
        onInvalidate();
      });
    }
    return result;
  };
  // Delegate TTY properties and event methods to the real stream, rather than buffering frames or
  // creating a second Writable queue. The returned write still preserves backpressure/callbacks.
  return new Proxy(stdout, {
    get(target, key) {
      if (key === "write") return write;
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
