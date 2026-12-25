/** Native placement must follow sibling-only layout updates, not just banner React commits. */
import { createElement } from "@my-react/react";
import { Box, Text, getBoundingBox, render } from "@my-react/react-terminal";

import { ArtifactPreviewBanner } from "./dist/components/ArtifactPreviewBanner.mjs";
import { AutocompleteList } from "./dist/components/AutocompleteList.mjs";
import { CommandOutput } from "./dist/components/CommandOutput.mjs";
import { CoreEnvProvider } from "./dist/context/core-env-context.mjs";
import { NativeTerminalImageSurfaceProvider } from "./dist/context/native-terminal-image-context.mjs";
import { useArtifactPreview } from "./dist/hooks/use-artifact-preview.mjs";
import { useAutocomplete } from "./dist/hooks/use-autocomplete.mjs";
import { useCommandOutput } from "./dist/hooks/use-command-output.mjs";
import { useSize } from "./dist/hooks/use-size.mjs";
import { NativeTerminalImageSurface } from "./dist/utils/native-terminal-image-surface.mjs";

export async function runArtifactPlacementSmoke({ FakeStdout, fakeStdin, settle, record }) {
  for (const transcriptRows of [0, 45]) {
    const stdout = new FakeStdout();
    const stdin = fakeStdin();
    const surface = new NativeTerminalImageSurface();
    surface.setProtocol("kitty");
    const preview = useArtifactPreview.getActions();
    const commands = useCommandOutput.getActions();
    const autocomplete = useAutocomplete.getActions();
    const path = `/artifact-layout-${transcriptRows}.png`;
    let decodes = 0;
    const data = new Uint8Array([137, 80, 78, 71]);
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
    let root;
    const tree = createElement(
      CoreEnvProvider,
      { value: env },
      createElement(
        NativeTerminalImageSurfaceProvider,
        { surface },
        createElement(
          Box,
          { ref: (node) => (root = node), flexDirection: "column", width: stdout.columns },
          transcriptRows ? createElement(Text, null, Array(transcriptRows).fill("transcript").join("\n")) : null,
          createElement(ArtifactPreviewBanner),
          createElement(CommandOutput),
          createElement(AutocompleteList),
          createElement(Text, null, "footer status")
        )
      )
    );
    let lastPaint;
    const measure = () => {
      if (!root) return null;
      // Find the banner's fixed 9-row body inside its 12-row bordered preview, not its text header.
      const findBody = (node) => {
        if (node.nodeName === "ink-box") {
          const bounds = getBoundingBox(node);
          if (bounds.height === 9 && node.parentNode && getBoundingBox(node.parentNode).height === 12) {
            return bounds;
          }
        }
        for (const child of node.childNodes ?? []) {
          const found = findBody(child);
          if (found) return found;
        }
        return null;
      };
      const body = findBody(root);
      if (!body) return null;
      return { ...body, y: body.y - Math.max(0, getBoundingBox(root).height - stdout.rows) };
    };
    const instance = render(tree, {
      stdout,
      stdin,
      exitOnCtrlC: false,
      patchConsole: false,
      terminalBuffer: true,
      renderProcess: false,
      standardReactLayoutTiming: true,
      onRender: () => {
        surface.refreshPlacement();
        lastPaint = { expected: measure(), frame: surface.getSnapshot().frame };
      },
    });
    try {
      await settle(250);
      const check = (label) => {
        const { expected, frame } = lastPaint ?? {};
        record(
          `artifact native placement ${label} (${transcriptRows} transcript rows)`,
          Boolean(
            expected &&
            frame &&
            frame.x === expected.x &&
            frame.y === expected.y &&
            frame.width === expected.width &&
            frame.height === expected.height
          ),
          { expected, actual: frame ? { x: frame.x, y: frame.y, width: frame.width, height: frame.height } : null }
        );
        return frame;
      };
      const initial = check("initial");
      for (const count of [7, 2, 9, 1]) {
        commands.show("Commands", Array.from({ length: count }, (_, i) => `command-${i}`).join("\n"));
        await settle(150);
        check(`list ${count}`);
      }
      commands.show(
        "/help",
        "  /settings [theme|display|diff|thinking|image-model [id|off]|config] │ Toggle UI appearance"
      );
      await settle(150);
      const ansi = new RegExp(`${String.fromCharCode(27)}\\\\[[0-9;?]*[A-Za-z]`, "g");
      const lastFrameChunk = stdout.chunks.filter((chunk) => chunk.length > 20).at(-1) ?? "";
      const commandRows = lastFrameChunk.replace(ansi, "").split("\n");
      record(
        "command output truncates oversized left content while keeping both columns on one row",
        commandRows.some((line) => line.includes("/settings") && line.includes("│ Toggle UI appearance")),
        { commandRows: commandRows.map((line) => line.trim()).filter(Boolean) }
      );
      commands.dismiss();
      await settle(150);
      check("list closed");
      for (const input of ["/", "/help", "/m", ""]) {
        autocomplete.update(input);
        await settle(150);
        check(`autocomplete ${input || "closed"}`);
      }
      autocomplete.update("/");
      await settle(150);
      record("autocomplete fixture opens actual command rows", useAutocomplete.getReadonlyState().visible);
      const revision = surface.getSnapshot().revision;
      autocomplete.selectNext();
      await settle(150);
      check("autocomplete selection");
      record(
        "selection-only repaint does not resubmit an unchanged image",
        surface.getSnapshot().revision === revision
      );
      autocomplete.update("");
      await settle(150);
      const restored = check("all lists closed");
      record(
        `artifact layout changes reuse prepared pixels (${transcriptRows} transcript rows)`,
        decodes === 1 && initial?.data === restored?.data,
        { decodes }
      );
      preview.hide();
      await settle(150);
      record("artifact closing releases native placement", surface.getSnapshot().frame === null);
    } finally {
      instance.unmount();
      commands.dismiss();
      autocomplete.update("");
      preview.reset();
    }
  }
}
