import { useApp } from "ink";
import { useEffect } from "react";

import { useWorkspacePanel } from "../hooks/use-workspace-panel.js";
import { claimSgrMouse, claimWheelAsArrows, setAlternateScreenActive } from "../utils/alternate-screen.js";
import { isExitSequence } from "../utils/exit-sequence.js";
import { isRuntimeSuspended } from "../utils/runtime-suspend.js";

import { PanelOverlay } from "./PanelOverlay.js";
import { WorkspaceFileMode } from "./WorkspaceFileMode.js";

export const WorkspacePanel = () => {
  const view = useWorkspacePanel((s) => s.view);
  const { setOptions } = useApp();

  // The browser is the one screen that owns the whole viewport: its tree/preview size
  // themselves to `screenHeight`, and while it is up the chat must not share the terminal's
  // scrollback with it. The alternate screen gives the panel a fixed viewport; leaving it makes
  // the renderer re-render the primary screen, which puts the chat back exactly where it was.
  //
  // A failure here is not fatal — without the switch the panel still renders (it did before),
  // it just shares the scrollback — so no error handling wraps the toggle.
  //
  // The wheel rides along in two halves.
  //
  // While this panel owns the screen it claims mouse reporting (1000 + 1006), so a wheel notch and a
  // click arrive as explicit events instead of keys — one shape the app can recognise. That is what
  // makes "the tree never scrolls" true: with the arrow translation alone a slow notch is an
  // isolated Up/Down byte, indistinguishable from a key press. The panel decodes those reports
  // itself (`WorkspaceFileMode`), and the input layer drops them everywhere else.
  //
  // xterm's alternate-scroll translation (1007) is kept as the fallback for a terminal that takes
  // neither tracking mode — and it is inert while tracking is on, because xterm prefers the mouse
  // report. Both are handed back through one release each, because a switch that is only half wired
  // is exactly the bug this replaced.
  //
  // Per-pane switching was the first attempt and put the modes on a timer with the focus change: the
  // terminal kept processing wheel input across the switch, so scrolling "continued a little" after
  // the user moved focus back to the preview. One claim for the panel's lifetime has no such edge.
  useEffect(() => {
    setOptions({ isAlternateBufferEnabled: true });
    setAlternateScreenActive(true);
    const releaseMouse = claimSgrMouse();
    const releaseWheel = claimWheelAsArrows();
    return () => {
      // Stop reporting first: the wheel translation then takes over for whatever is left, which the
      // release below quarantines.
      releaseMouse();
      // Give the wheel mode back before anything can bail out of this cleanup: the tail of the last
      // gesture is still in the pipe, and the release opens the window that swallows it
      // (`wheel-settle.ts`). A plain stdout write, so it is safe on the handoff path below — the
      // renderer's own teardown is what made switching buffers throw EPIPE there, not this.
      releaseWheel();
      setAlternateScreenActive(false);
      // A handoff unmounts the app on purpose: the renderer is torn down and rebuilt, and asking the
      // dying renderer to switch buffers throws EPIPE out of its render worker. The screen was
      // already released when the handoff started (see the editor action), and the renderer the
      // resume creates starts on the primary screen, so there is nothing left to switch here.
      //
      // An EXIT unmounts for the same reason and must skip it too — and this is the common path, not
      // an edge: the CLI host awaits `destroy()` (which ends the render worker) before it unmounts,
      // so the switch met a closed pipe and surfaced as "Render worker error: write EPIPE" while the
      // session was already gone. The host leaves the alternate screen itself, reading the ownership
      // before it unmounts.
      if (isRuntimeSuspended() || isExitSequence()) return;
      setOptions({ isAlternateBufferEnabled: false });
    };
  }, [setOptions]);

  return (
    <PanelOverlay open={view === "workspace"}>
      <WorkspaceFileMode />
    </PanelOverlay>
  );
};
