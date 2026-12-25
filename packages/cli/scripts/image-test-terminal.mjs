/** VT replay of actual renderer output. xterm has no Kitty decoder: translate APC packets to a
 * private DCS handler and track their final-chunk cursor as a scrolling marker. Text/scroll/CUP/
 * erase/save/restore semantics are executed by xterm, not inferred from the app surface. */
import { createRequire } from "node:module";
import { Writable } from "node:stream";

// xterm's CommonJS bundle does not expose a synthetic named Terminal export in Node.
const { Terminal } = createRequire(import.meta.url)("@xterm/xterm");

export function createImageTestTerminal(columns = 80, rows = 40) {
  const terminal = new Terminal({ cols: columns, rows, allowProposedApi: true });
  const placements = [];
  let marker = null;
  let pending = null;
  let placement = null;
  terminal.parser.registerDcsHandler({ final: "z" }, (data) => {
    const controls = Object.fromEntries(
      data
        .split(";", 1)[0]
        .split(",")
        .map((part) => part.split("="))
    );
    if (controls.a === "d") {
      marker?.dispose();
      marker = placement = null;
    }
    if (controls.a === "T") pending = controls;
    if (pending && controls.m === "0") {
      marker?.dispose();
      marker = terminal.registerMarker(0);
      placement = {
        x: terminal.buffer.active.cursorX,
        columns: Number(pending.c),
        rows: Number(pending.r),
      };
      placements.push({ ...placement, y: terminal.buffer.active.cursorY });
      pending = null;
    }
    return true;
  });
  class Output extends Writable {
    columns = columns;
    rows = rows;
    isTTY = true;
    chunks = [];
    _write(chunk, _encoding, done) {
      const text = String(chunk);
      this.chunks.push(text);
      // A real PTY applies ONLCR to LF. Without it, the replay incorrectly stair-steps text.
      const replay = text
        .replace(/\n/g, "\r\n")
        // eslint-disable-next-line no-control-regex -- translate Kitty APC into the test DCS handler.
        .replace(/\x1b_G([^\x1b]*)\x1b\\/g, (_, packet) => `\x1bPz${packet}\x1b\\`);
      terminal.write(replay, done);
    }
  }
  const stdout = new Output();
  return {
    terminal,
    stdout,
    placements,
    flush: () => new Promise((resolve) => stdout.write("", resolve)),
    getPlacement: () =>
      marker && !marker.isDisposed ? { ...placement, y: marker.line - terminal.buffer.active.baseY } : null,
    lines: () => {
      const buffer = terminal.buffer.active;
      return Array.from(
        { length: stdout.rows },
        (_, y) => buffer.getLine(buffer.baseY + y)?.translateToString(true) ?? ""
      );
    },
  };
}
