// Must precede the renderer import: CI write mode bypasses the interactive terminal path.
import "../../app/scripts/render-smoke/neutralize-ci-env.mjs";

import { createElement as h } from "@my-react/react";
import { Box, Text, render } from "@my-react/react-terminal";
import assert from "node:assert/strict";
import { Readable } from "node:stream";

import { ArtifactPreviewBanner } from "../../app/scripts/render-smoke/dist/components/ArtifactPreviewBanner.mjs";
import { AutocompleteList } from "../../app/scripts/render-smoke/dist/components/AutocompleteList.mjs";
import { CommandOutput } from "../../app/scripts/render-smoke/dist/components/CommandOutput.mjs";
import { CoreEnvProvider } from "../../app/scripts/render-smoke/dist/context/core-env-context.mjs";
import { NativeTerminalImageSurfaceProvider } from "../../app/scripts/render-smoke/dist/context/native-terminal-image-context.mjs";
import { useArtifactPreview } from "../../app/scripts/render-smoke/dist/hooks/use-artifact-preview.mjs";
import { useAutocomplete } from "../../app/scripts/render-smoke/dist/hooks/use-autocomplete.mjs";
import { useCommandOutput } from "../../app/scripts/render-smoke/dist/hooks/use-command-output.mjs";
import { useSize } from "../../app/scripts/render-smoke/dist/hooks/use-size.mjs";
import { NativeTerminalImageSurface } from "../../app/scripts/render-smoke/dist/utils/native-terminal-image-surface.mjs";
import { TerminalImageRenderer } from "../dist/terminal-image-renderer.mjs";
import { TerminalRenderLease } from "../dist/terminal-render-lease.mjs";
import { createTerminalRenderStream } from "../dist/terminal-render-stream.mjs";

import { createImageTestTerminal } from "./image-test-terminal.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Stream delegation, coalescing, no recursion, and lease revocation on the microtask boundary.
{
  const writes = [];
  let notifications = 0;
  const target = {
    columns: 80,
    write(chunk, callback) {
      assert.equal(this, target);
      writes.push(chunk);
      callback?.();
      return false;
    },
  };
  const stream = createTerminalRenderStream(target, () => {
    notifications++;
    target.write("image output bypasses renderer observer");
  });
  let callback = false;
  assert.equal(
    stream.write("\n", () => (callback = true)),
    false,
    "backpressure is preserved"
  );
  stream.write("\x1b[2J");
  assert.equal(stream.columns, 80);
  assert.equal(callback, true);
  await sleep(0);
  assert.equal(notifications, 1, "one notification per synchronous write burst, no image-output recursion");
  stream.write("\x1b[4;5H\x1b[32mselection\r");
  await sleep(0);
  assert.equal(notifications, 1, "plain CUP/SGR/CR text updates do not invalidate placement");
  assert.equal(writes.length, 4);
}

for (const transcriptRows of [0, 65]) {
  const vt = createImageTestTerminal();
  const { stdout } = vt;
  const stdin = new Readable({ read() {} });
  stdin.isTTY = true;
  stdin.setRawMode = stdin.ref = stdin.unref = () => {};
  const surface = new NativeTerminalImageSurface();
  surface.setProtocol("kitty");
  const renderer = new TerminalImageRenderer(surface, stdout);
  const lease = new TerminalRenderLease();
  const preview = useArtifactPreview.getActions();
  const commands = useCommandOutput.getActions();
  const autocomplete = useAutocomplete.getActions();
  // Multiple Kitty chunks exercise the FINAL packet's cursor rather than the upload's first packet.
  // Pixel decoding is deliberately not simulated by the VT placement tracker.
  const data = new Uint8Array(7000).fill(97);
  let decodes = 0;
  const path = `/terminal-placement-${transcriptRows}.png`;
  const env = {
    rootPath: "/",
    fs: {
      stat: async () => ({ isFile: true, size: data.length, mtime: new Date(0) }),
      readFile: async () => data,
    },
    imageToPng: async () => {
      decodes++;
      return {
        data,
        width: 40,
        height: 20,
        imageWidth: 40,
        imageHeight: 20,
        region: { x: 0, y: 0, width: 40, height: 20 },
      };
    },
  };
  useSize.getActions().setState({ columns: stdout.columns, rows: stdout.rows });
  preview.reset();
  preview.sync([{ kind: "image", path }]);
  preview.toggle();
  commands.dismiss();
  autocomplete.update("");
  let renders = 0;
  const onRender = (isCurrent) => {
    renders++;
    renderer.paint(isCurrent);
  };
  const binding = renderer.bind(lease, onRender);
  // Negative control for this regression: bypass the stdout observer just as the old host did.
  const legacy = process.env.CODENT_IMAGE_TEST_LEGACY === "1";
  const instance = render(
    h(
      CoreEnvProvider,
      { value: env },
      h(
        NativeTerminalImageSurfaceProvider,
        { surface },
        h(
          Box,
          { flexDirection: "column", width: stdout.columns },
          transcriptRows ? h(Text, null, Array(transcriptRows).fill("transcript").join("\n")) : null,
          h(ArtifactPreviewBanner),
          h(CommandOutput),
          h(AutocompleteList),
          h(Text, null, "footer status")
        )
      )
    ),
    {
      stdin,
      exitOnCtrlC: false,
      patchConsole: false,
      terminalBuffer: true,
      renderProcess: false,
      standardReactLayoutTiming: true,
      ...(legacy ? { stdout, onRender: binding.onRender } : binding),
    }
  );
  const settle = async (ms = 150) => {
    await sleep(ms);
    await vt.flush();
  };
  const check = (label) => {
    const lines = vt.lines();
    // Independent oracle: find the ACTUALLY PAINTED preview border/header, not Yoga/surface bounds.
    const header = lines.findIndex((line) => line.includes(`terminal-placement-${transcriptRows}.png — image`));
    const bottom = lines.findIndex((line, y) => y > header && line.includes("└"));
    const placed = vt.getPlacement();
    assert.ok(header >= 0 && bottom > header, `${label}: preview border/header must be in VT cells`);
    assert.ok(placed, `${label}: image anchor survives renderer output (${transcriptRows} transcript rows)`);
    assert.equal(placed.y, header + 1, `${label}: native image starts under the painted header`);
    assert.equal(placed.x, lines[header].indexOf("│") + 2, `${label}: native image stays inside the left border`);
    assert.ok(placed.y + placed.rows <= bottom, `${label}: image stays above the painted bottom border`);
    assert.ok(placed.x + placed.columns < lines[header].lastIndexOf("│"), `${label}: image stays inside right border`);
  };
  try {
    await settle(300);
    check("initial");
    autocomplete.update("/");
    await settle();
    check("autocomplete open");
    const count = vt.placements.length;
    autocomplete.selectNext();
    await settle();
    check("selection-only repaint");
    assert.equal(vt.placements.length, count, "selection-only repaint must not retransmit the image");
    autocomplete.update("/help");
    await settle();
    check("autocomplete shrunk");
    const before = { renders, placements: vt.placements.length, revision: surface.getSnapshot().revision };
    // The renderer's 500ms scrollback verification/fullRender is outside Ink.onRender.
    await settle(900);
    check("after delayed scrollback rebuild");
    if (transcriptRows) {
      assert.equal(renders, before.renders, "rebuild must exercise output without another Ink frame");
      assert.equal(surface.getSnapshot().revision, before.revision, "app geometry is unchanged by rebuild");
      assert.ok(vt.placements.length > before.placements, "terminal invalidation still restores the image");
    }
    autocomplete.update("");
    await settle(900);
    check("autocomplete closed and settled");
    for (const count of [9, 2, 7, 1]) {
      commands.show("Commands", Array(count).fill("command output").join("\n"));
      await settle(800);
      check(`command output ${count}`);
    }
    commands.dismiss();
    await settle(800);
    check("command output closed");
    assert.equal(decodes, 1, "renderer invalidation must reuse prepared pixels");
    preview.hide();
    await settle();
    assert.equal(vt.getPlacement(), null, "closing preview clears its terminal image anchor");
    const end = vt.placements.length;
    binding.stdout.write("\x1b[2J");
    await settle(0);
    assert.equal(vt.placements.length, end, "late rebuild cannot resurrect a closed preview");
  } finally {
    lease.release();
    instance.unmount();
    commands.dismiss();
    autocomplete.update("");
    preview.reset();
    vt.terminal.dispose();
  }
}

// iTerm2 must not gain post-paint ECH; queued output callbacks must obey mount leases.
for (const protocol of ["kitty", "iterm2"]) {
  const writes = [];
  const stdout = {
    write: (text) => {
      writes.push(text);
      return true;
    },
  };
  const surface = new NativeTerminalImageSurface();
  surface.setProtocol(protocol);
  surface.setFrame({ version: "one", data: new Uint8Array([1]), x: 3, y: 4, width: 10, height: 4, aspectRatio: 2 });
  const renderer = new TerminalImageRenderer(surface, stdout);
  const lease = new TerminalRenderLease();
  const binding = renderer.bind(lease, (isCurrent) => renderer.paint(isCurrent));
  binding.onRender();
  const before = writes.length;
  binding.stdout.write("\x1b[2Jnew text\n");
  await sleep(0);
  assert.equal(writes.length, before + (protocol === "kitty" ? 2 : 1), `${protocol} post-paint policy`);
  binding.stdout.write("\n");
  lease.release();
  const released = writes.length;
  await sleep(0);
  assert.equal(writes.length, released, "revoked renderer microtask must not write images");
}
// A replaced mount's queued refresh and delayed write error cannot corrupt its successor.
{
  const callbacks = [];
  const writes = [];
  const stdout = {
    write(text, callback) {
      writes.push(text);
      if (callback) callbacks.push(callback);
      return true;
    },
  };
  const surface = new NativeTerminalImageSurface();
  surface.setProtocol("kitty");
  const frame = { version: "old", data: new Uint8Array([1]), x: 3, y: 4, width: 10, height: 4, aspectRatio: 2 };
  surface.setFrame(frame);
  const renderer = new TerminalImageRenderer(surface, stdout);
  const lease = new TerminalRenderLease();
  const old = renderer.bind(lease, (isCurrent) => renderer.paint(isCurrent));
  old.onRender();
  old.stdout.write("\n");
  lease.release();
  const current = renderer.bind(lease, (isCurrent) => renderer.paint(isCurrent));
  surface.setFrame({ ...frame, version: "new" });
  current.onRender();
  const before = writes.length;
  callbacks[0](new Error("old mount write failed late"));
  await sleep(0);
  assert.equal(surface.getSnapshot().protocol, "kitty", "old write failure must not disable the new mount");
  assert.equal(writes.length, before, "old queued invalidation must not repaint the new mount");
  // Match the installed renderer's await boundary: output observer runs before Ink's onRender.
  current.stdout.write("\n");
  await sleep(0);
  current.onRender();
  assert.equal(writes.length, before + 2, "one renderer output plus exactly one restored image per frame");
  lease.release();
}
console.log(
  "validate:terminal-image-renderer — VT output, delayed rebuild, cursor placement, leases and iTerm2 policy ok"
);
