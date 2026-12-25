import assert from "node:assert/strict";

import {
  TerminalImageInputStream,
  negotiateTerminalImageProtocol,
  requiresTerminalImageInputFiltering,
  terminalImagePreference,
} from "../dist/terminal-image-protocol.mjs";
import { TerminalRenderLease } from "../dist/terminal-render-lease.mjs";

const ESC = "\u001b";
const ST = `${ESC}\\`;

function collectOutput(stream) {
  let output = "";
  stream.on("data", (chunk) => (output += chunk.toString("utf8")));
  return () => output;
}

function createInput(timeoutMs = 30) {
  const writes = [];
  const stream = new TerminalImageInputStream({ isTTY: true }, (data) => writes.push(data), timeoutMs);
  return { stream, writes };
}

{
  const { stream, writes } = createInput();
  const output = collectOutput(stream);
  const pending = stream.requestKitty();
  assert.match(writes[0], /a=q,i=1/);
  stream.write(`left${ESC}_Gi=1;`);
  assert.equal(output(), "left", "text before a split protocol response is delivered immediately");
  stream.write(`OK${ST}right`);
  assert.equal(await pending, true);
  assert.equal(output(), "leftright", "the Kitty reply is removed while adjacent input remains");
  stream.end();
}

{
  const { stream } = createInput();
  const output = collectOutput(stream);
  const pending = stream.requestKitty();
  stream.write(`${ESC}_Gi=999;OK${ST}x`);
  assert.equal(output(), `${ESC}_Gi=999;OK${ST}x`, "unmatched replies are preserved");
  stream.write(`${ESC}_Gi=1;OK${ST}`);
  assert.equal(await pending, true);
  assert.equal(output(), `${ESC}_Gi=999;OK${ST}x`, "the matching reply is removed");
  stream.end();
}

{
  const { stream } = createInput(10);
  const output = collectOutput(stream);
  const pending = stream.requestKitty();
  stream.write("typing");
  assert.equal(output(), "typing", "ordinary keyboard input is not delayed while a query waits");
  assert.equal(await pending, false, "a timeout falls back");
  stream.write(`${ESC}_Gi=1;`);
  assert.equal(output(), "typing", "a late split Ghostty reply prefix is retained, not echoed to the UI");
  stream.write(`OK${ST}after`);
  assert.equal(output(), "typingafter", "a late split Kitty reply is consumed without losing adjacent input");
  stream.end();
}

{
  const { stream } = createInput();
  const output = collectOutput(stream);
  const pending = stream.requestIterm2();
  const report = `${ESC}]1337;Capabilities = F${ST}`;
  for (const byte of Buffer.from(report)) stream.write(Buffer.from([byte]));
  stream.write(Buffer.from("\u0007你🙂"));
  assert.equal(await pending, true, "a capability response split at every byte is removed");
  assert.equal(output(), "\u0007你🙂", "BEL and split UTF-8 user input survive byte-by-byte chunks");
  stream.end();
}

{
  let rawMode;
  let refs = 0;
  const source = {
    isTTY: true,
    columns: 90,
    rows: 31,
    setRawMode(mode) {
      rawMode = mode;
    },
    ref() {
      refs++;
    },
    unref() {
      refs--;
    },
  };
  const stream = new TerminalImageInputStream(source, () => {});
  assert.equal(stream.columns, 90);
  assert.equal(stream.rows, 31);
  assert.equal(stream.setRawMode(true), stream);
  assert.equal(rawMode, true, "raw mode is forwarded to the real stdin");
  assert.equal(stream.ref(), stream);
  assert.equal(stream.unref(), stream);
  assert.equal(refs, 0, "ref/unref are forwarded and remain chainable");
  stream.end();
}

{
  const { stream } = createInput(10);
  const output = collectOutput(stream);
  const pending = stream.requestIterm2();
  assert.equal(await pending, false, "iTerm2 timeout falls back");
  stream.write(ESC);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(output(), ESC, "an Esc key is flushed once the reply grace window expires");
  stream.end();
}

{
  const { stream } = createInput(10);
  const output = collectOutput(stream);
  const pending = stream.requestIterm2();
  stream.write(`${ESC}]1337;Capab`);
  assert.equal(output(), "", "a half-received capability reply is held across the probe timeout");
  assert.equal(await pending, false, "iTerm2 timeout still falls back with a partial reply buffered");
  stream.write(`ilities = F${ST}`);
  assert.equal(output(), "", "a reply completed after the timeout is consumed during the grace window");
  stream.end();
}

{
  const { stream } = createInput(10);
  const output = collectOutput(stream);
  const pending = stream.requestIterm2();
  assert.equal(await pending, false);
  stream.write(`key${ESC}]1337;Capabilities = F${ST}more`);
  assert.equal(output(), "keymore", "a late complete reply and adjacent user input in one chunk are separated");
  stream.end();
}

{
  const { stream } = createInput(10);
  const output = collectOutput(stream);
  const pending = stream.requestIterm2();
  assert.equal(await pending, false);
  stream.write(`${ESC}]1337;Cap`);
  assert.equal(output(), "", "a late partial reply arriving after timeout is retained");
  stream.write(`abilities = F\u0007tail`);
  assert.equal(output(), "tail", "a late split reply with a BEL terminator is consumed without losing input");
  stream.end();
}

{
  const { stream, writes } = createInput();
  const output = collectOutput(stream);
  const pending = stream.requestIterm2();
  assert.match(writes[0], /1337;Capabilities/);
  stream.write(`${ESC}]1337;Capabilities = F${ST}kept`);
  assert.equal(await pending, true);
  assert.equal(output(), "kept", "user input beside the iTerm2 report is preserved");
  stream.write("key");
  assert.equal(output(), "keptkey", "iTerm2 capability response does not enter the input system");
  stream.end();
}

{
  const { stream, writes } = createInput();
  const pending = negotiateTerminalImageProtocol({
    stream,
    isTty: true,
    screenReader: false,
    environment: { TERM_PROGRAM: "iTerm.app", CODENT_TERMINAL_IMAGES: "on" },
  });
  assert.match(writes[0], /1337;Capabilities/);
  stream.write(`${ESC}]1337;Capabilities = F${ST}`);
  assert.equal(await pending, "iterm2", "explicitly enabled iTerm2 is checked through its capability report");
  assert.equal(requiresTerminalImageInputFiltering({ TERM_PROGRAM: "iTerm.app", CODENT_TERMINAL_IMAGES: "on" }), true);
  assert.equal(requiresTerminalImageInputFiltering({ TERM_PROGRAM: "iTerm.app" }), false);
  stream.end();
}

{
  const { stream, writes } = createInput(5);
  const pending = negotiateTerminalImageProtocol({
    stream,
    isTty: true,
    screenReader: false,
    environment: { TERM_PROGRAM: "iTerm.app", CODENT_TERMINAL_IMAGES: "on" },
  });
  assert.match(writes[0], /1337;Capabilities/);
  await new Promise((resolve) => setTimeout(resolve, 8));
  assert.equal(await pending, null, "iTerm2 falls back when its capability report times out");
  stream.end();
}

{
  const { stream, writes } = createInput();
  const protocol = await negotiateTerminalImageProtocol({
    stream,
    isTty: true,
    screenReader: false,
    environment: { TERM_PROGRAM: "kitty", CODENT_TERMINAL_IMAGES: "on" },
  });
  assert.equal(protocol, "kitty", "explicitly enabled Kitty is accepted by its application identity");
  assert.equal(writes.length, 0, "known Kitty does not need a capability query");
  assert.equal(requiresTerminalImageInputFiltering({ TERM_PROGRAM: "kitty", CODENT_TERMINAL_IMAGES: "on" }), false);
  stream.end();
}

{
  const { stream, writes } = createInput();
  const protocol = await negotiateTerminalImageProtocol({
    stream,
    isTty: true,
    screenReader: false,
    environment: { TERM_PROGRAM: "ghostty", CODENT_TERMINAL_IMAGES: "on" },
  });
  assert.equal(protocol, "kitty", "Ghostty uses its Kitty graphics support without a query");
  assert.equal(writes.length, 0, "Ghostty receives no Kitty probe, preserving direct renderer stdin");
  stream.end();
}

{
  const { stream, writes } = createInput();
  const protocol = await negotiateTerminalImageProtocol({
    stream,
    isTty: true,
    screenReader: false,
    environment: { TERM: "xterm-ghostty", CODENT_TERMINAL_IMAGES: "on" },
  });
  assert.equal(protocol, "kitty", "Ghostty is also recognized by TERM when TERM_PROGRAM is missing");
  assert.equal(writes.length, 0);
  stream.end();
}

{
  const { stream, writes } = createInput();
  const protocol = await negotiateTerminalImageProtocol({
    stream,
    isTty: true,
    screenReader: false,
    environment: { TERM_PROGRAM: "ghostty" },
  });
  assert.equal(protocol, "kitty", "direct Ghostty automatically uses native images without opt-in");
  assert.equal(writes.length, 0);
  stream.end();
}

{
  const { stream, writes } = createInput();
  const protocol = await negotiateTerminalImageProtocol({
    stream,
    isTty: true,
    screenReader: false,
    environment: { TERM_PROGRAM: "unknown-terminal", CODENT_TERMINAL_IMAGES: "on" },
  });
  assert.equal(protocol, null, "explicit opt-in does not bypass terminal application validation");
  assert.equal(writes.length, 0);
  stream.end();
}

{
  const { stream, writes } = createInput();
  const protocol = await negotiateTerminalImageProtocol({
    stream,
    isTty: true,
    screenReader: false,
    environment: { TERM_PROGRAM: "iTerm.app", CODENT_TERMINAL_IMAGES: "off" },
  });
  assert.equal(protocol, null, "explicit opt-out wins even when the terminal application is supported");
  assert.equal(writes.length, 0);
  stream.end();
}

{
  const { stream, writes } = createInput();
  const protocol = await negotiateTerminalImageProtocol({
    stream,
    isTty: true,
    screenReader: true,
    environment: { TERM_PROGRAM: "ghostty", CODENT_TERMINAL_IMAGES: "on" },
  });
  assert.equal(protocol, null, "screen reader mode keeps the accessible text path");
  assert.equal(writes.length, 0);
  stream.end();
}

{
  const { stream, writes } = createInput();
  const protocol = await negotiateTerminalImageProtocol({
    stream,
    isTty: false,
    screenReader: false,
    environment: { TERM_PROGRAM: "ghostty", CODENT_TERMINAL_IMAGES: "on" },
  });
  assert.equal(protocol, null);
  assert.equal(writes.length, 0, "non-TTY output receives no protocol query");
  stream.end();
}

{
  const { stream, writes } = createInput();
  const protocol = await negotiateTerminalImageProtocol({
    stream,
    isTty: true,
    screenReader: false,
    environment: { TERM_PROGRAM: "ghostty", TMUX: "/tmp/tmux-1000/default,123,0", CODENT_TERMINAL_IMAGES: "on" },
  });
  assert.equal(protocol, null, "a multiplexer is not accepted from its inherited terminal application identity");
  assert.equal(writes.length, 0);
  assert.equal(
    requiresTerminalImageInputFiltering({
      TERM_PROGRAM: "iTerm.app",
      TMUX: "/tmp/tmux-1000/default,123,0",
      CODENT_TERMINAL_IMAGES: "on",
    }),
    false
  );
  stream.end();
}

// Auto never adds a stdin transform: only the existing explicit iTerm2 path needs filtering.
for (const environment of [
  { TERM_PROGRAM: "ghostty" },
  { TERM_PROGRAM: "kitty" },
  { TERM: "xterm-ghostty" },
  { TERM: "xterm-kitty" },
  { KITTY_WINDOW_ID: "12" },
  { TERM_PROGRAM: "ghostty", CODENT_TERMINAL_IMAGES: "auto" },
]) {
  const { stream, writes } = createInput();
  assert.equal(terminalImagePreference(environment), "auto");
  assert.equal(requiresTerminalImageInputFiltering(environment), false, "auto keeps renderer stdin unchanged");
  assert.equal(
    await negotiateTerminalImageProtocol({ stream, isTty: true, screenReader: false, environment }),
    "kitty"
  );
  assert.deepEqual(writes, [], "automatic selection never writes a query");
  stream.end();
}

for (const environment of [
  {},
  { TERM_PROGRAM: "iTerm.app" },
  { TERM_PROGRAM: "iTerm.app", CODENT_TERMINAL_IMAGES: "auto" },
  { TERM_PROGRAM: "Apple_Terminal", KITTY_WINDOW_ID: "12" },
  { TERM_PROGRAM: "vscode", TERM: "xterm-kitty" },
  { TERM: "alacritty" },
  ...["off", "0", "false", "invalid"].map((value) => ({
    TERM_PROGRAM: "ghostty",
    CODENT_TERMINAL_IMAGES: value,
  })),
  ...["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "MOSH_CONNECTION"].map((key) => ({
    TERM_PROGRAM: "ghostty",
    [key]: "remote",
  })),
  ...["TMUX", "STY", "ZELLIJ", "ZELLIJ_SESSION_NAME"].flatMap((key) =>
    [undefined, "on"].map((preference) => ({
      TERM_PROGRAM: "ghostty",
      [key]: "multiplexer",
      CODENT_TERMINAL_IMAGES: preference,
    }))
  ),
  ...["screen", "screen-256color", "tmux-256color"].map((TERM) => ({
    TERM_PROGRAM: "ghostty",
    TERM,
  })),
]) {
  const { stream, writes } = createInput();
  assert.equal(requiresTerminalImageInputFiltering(environment), false);
  assert.equal(
    await negotiateTerminalImageProtocol({ stream, isTty: true, screenReader: false, environment }),
    null,
    `unsafe/unsupported auto environment falls back: ${JSON.stringify(environment)}`
  );
  assert.deepEqual(writes, []);
  stream.end();
}

// Stale Kitty hints must not skip the current application's iTerm2 capability check.
{
  const environment = { TERM_PROGRAM: "iTerm.app", KITTY_WINDOW_ID: "12", CODENT_TERMINAL_IMAGES: "on" };
  const { stream, writes } = createInput();
  assert.equal(requiresTerminalImageInputFiltering(environment), true);
  const pending = negotiateTerminalImageProtocol({ stream, isTty: true, screenReader: false, environment });
  assert.match(writes[0], /1337;Capabilities/);
  stream.write(`${ESC}]1337;Capabilities = F${ST}`);
  assert.equal(await pending, "iterm2");
  stream.end();
}

for (const overrides of [{ isTty: false }, { screenReader: true }]) {
  const { stream, writes } = createInput();
  assert.equal(
    await negotiateTerminalImageProtocol({
      stream,
      isTty: true,
      screenReader: false,
      environment: { TERM_PROGRAM: "ghostty" },
      ...overrides,
    }),
    null
  );
  assert.deepEqual(writes, []);
  stream.end();
}

// Simulate a renderer's delayed final onRender and a capability Promise crossing unmount/remount.
{
  const lease = new TerminalRenderLease();
  const output = [];
  let completeNegotiation;
  let pending;
  const frame = lease.bind((isCurrent) => {
    output.push("paint");
    pending = new Promise((resolve) => (completeNegotiation = resolve)).then(() => {
      if (isCurrent()) output.push("set-protocol");
    });
  });
  frame();
  assert.deepEqual(output, ["paint"], "the first frame does not wait for capability negotiation");
  lease.release();
  frame();
  completeNegotiation();
  await pending;
  assert.deepEqual(output, ["paint"], "no old frame or old negotiation may write after handoff");
  const resumedFrame = lease.bind(() => output.push("resumed-paint"));
  frame();
  resumedFrame();
  assert.deepEqual(output, ["paint", "resumed-paint"], "only the new mount owns frame output");
  lease.release();
  resumedFrame();
  assert.deepEqual(output, ["paint", "resumed-paint"], "exit invalidates the final queued frame too");
}

console.log("validate:terminal-image-protocol — ok");
