/**
 * Alternate-screen ownership, and the terminal modes that ride with it.
 *
 * The alternate screen is terminal-global, not per component, so exactly one owner may switch
 * it on. Today that is the workspace browser: its tree and preview size themselves to the full
 * screen height, and it must not share the terminal's scrollback with the chat while it is up.
 * Every other screen keeps the normal buffer (native scrollback, native selection).
 *
 * The host reads {@link isAlternateScreenActive} on exit. A report painted while the alternate
 * screen owns the terminal is discarded when the screen is left, so the host leaves it first and
 * prints the report on the normal screen instead.
 */

import { beginWheelSettle } from "./wheel-settle.js";

let active = false;
let wheelArrowsEnabled = false;
let sgrMouseEnabled = false;

/** Whether a panel currently owns the terminal's alternate screen. */
export function isAlternateScreenActive(): boolean {
  return active;
}

/** Mark the alternate screen as entered (true) or left (false). Owned by the panel. */
export function setAlternateScreenActive(value: boolean): void {
  active = value;
}

/**
 * xterm "alternate scroll" (mode 1007): while the alternate screen is active, a wheel tick is
 * delivered as an Up/Down key press.
 *
 * That is exactly what the browser wants. It has no pointer model — its two panes are driven by
 * the arrow keys (the tree moves its cursor, the preview scrolls) — so this one mode makes the
 * wheel work with no mouse parsing at all. It also leaves the mouse unclaimed, so click-drag text
 * selection over a preview keeps working.
 *
 * One pane outgrew it: the tree must not scroll with the wheel at all, and a slow notch is
 * indistinguishable from a key press once it has been translated (see {@link enableSgrMouse}). That
 * pane claims real mouse reporting on top of this mode; the translation below is the panel's
 * default and comes back the moment focus leaves the tree.
 *
 * Only the alternate screen translates the wheel, which is why this is safe to switch on here and
 * nowhere else: the chat runs on the normal buffer, so a wheel tick there stays a terminal
 * scrollback scroll and never reaches the app. (The `/` command menu only ever scrolled on the
 * wheel back when the *whole* app wore the alternate screen.)
 *
 * Writing this mode is content-neutral — unlike a screen clear, it does not desync the renderer's
 * row model.
 *
 * The switch is paired: {@link disableWheelAsArrows} gives the mode back, and {@link claimWheelAsArrows}
 * returns both as one release so a screen cannot acquire half of it. `MY_AGENT_DISABLE_MOUSE=1`
 * turns the whole capability off (a kill switch is not optional: a terminal that mishandles 1007
 * leaves the user with no way out otherwise).
 */
export function enableWheelAsArrows(): void {
  if (wheelArrowsEnabled) return;
  if (isMouseDisabledByEnv()) return;
  // Terminal-only by nature, and guarded like every other platform read in this package
  // (`use-size`, `file-icons`, `colorEnabled`): 1007 is an escape sequence for a real TTY, and a
  // browser host has no `process` at all — the playground defines none, so reading
  // `process.stdout.isTTY` threw a ReferenceError straight out of the workspace panel's mount
  // effect and the web app never rendered. A host without a TTY keeps its native wheel handling.
  const stdout = tty();
  if (!stdout) return;
  stdout.write("\x1b[?1007h");
  wheelArrowsEnabled = true;
}

/**
 * Give mode 1007 back. A no-op unless {@link enableWheelAsArrows} switched it on in this process:
 * xterm ships 1007 enabled by default, so writing `?1007l` unconditionally would change the
 * terminal for everything else running in it (a `less` or `vim` that relies on wheel→arrow), which
 * is a side effect on somebody else's state rather than a restore.
 */
export function disableWheelAsArrows(): void {
  if (!wheelArrowsEnabled) return;
  wheelArrowsEnabled = false;
  tty()?.write("\x1b[?1007l");
}

/** Whether this process switched mode 1007 on and has not given it back yet. */
export function isWheelAsArrowsEnabled(): boolean {
  return wheelArrowsEnabled;
}

/**
 * Switch the wheel→arrow translation on and return its release.
 *
 * The pair exists so a screen cannot do one half: the leak this fixes was an `enable` with no
 * matching `disable` anywhere in the repository, which only surfaced once the app stayed in the
 * alternate screen. The release also starts the {@link beginWheelSettle} window, because the
 * terminal may already have translated a tick that has not reached the app yet.
 */
export function claimWheelAsArrows(): () => void {
  enableWheelAsArrows();
  return () => {
    disableWheelAsArrows();
    beginWheelSettle();
  };
}

/**
 * The bytes a last-resort exit has to write to hand this module's modes back.
 *
 * Empty when nothing was claimed, so a host that never opened the panel leaves the terminal's own
 * 1007 default alone. Used by the `process.once("exit")` restore, which runs on paths that exit
 * without unmounting (a fatal bootstrap error, a signal) — the normal path gives the mode back
 * through the panel's own cleanup.
 */
export function wheelModeReleaseSequence(): string {
  return wheelArrowsEnabled ? "\x1b[?1007l" : "";
}

/** Drop the ownership mark without writing (host teardown after the release sequence, tests). */
export function resetWheelAsArrows(): void {
  wheelArrowsEnabled = false;
}

/**
 * SGR mouse reporting (modes 1000 + 1006): a wheel tick arrives as an explicit event
 * (`ESC [ < 64 ; col ; row M`) instead of an Up/Down byte.
 *
 * The two panes want opposite things from the same wheel. A translated notch (1007) is an arrow byte,
 * and while the preview is happy with that — it scrolls on arrows, and keeping the mouse unclaimed is
 * what lets click-drag selection over the code keep working — the tree must not scroll with the wheel
 * at all. Translation makes that impossible to guarantee: a slow notch arrives as an isolated
 * Up/Down byte that no timing rule can tell from a key press (the gesture gate in
 * `workspace-scroll.ts` only catches the fast tail). A tracking mode is the one lever that removes
 * the ambiguity: per xterm, while any tracking mode is enabled the wheel is reported as a mouse event
 * and is *not* translated into arrows. So the panel claims reporting for as long as it owns the
 * screen and decodes the wheel itself (`mouse-report.ts`): the tree ignores it, the preview scrolls.
 *
 * Claimed once per panel, never per focus. Per-focus toggling was tried and left the terminal
 * processing wheel input across the switch — scrolling "continued a little" after focus moved back to
 * the preview. One claim has no transition to leak through.
 *
 * The cost is native click-drag selection inside the panel: with tracking on, a drag is reported
 * instead of selected (most terminals still select with Shift held). That is the trade for a tree
 * that cannot be scrolled by accident.
 *
 * 1000 = report button press/release (that is how a wheel is reported), 1006 = SGR encoding (the
 * legacy X10 encoding is 6 bytes and cannot carry a coordinate past column 223). No motion mode
 * (1002/1003) is claimed: drags would flood stdin and nothing here wants them.
 */
export function enableSgrMouse(): void {
  if (sgrMouseEnabled) return;
  if (isMouseDisabledByEnv()) return;
  // TTY-gated for the same reason as 1007: a browser host has no `process` at all, and an escape
  // sequence written into a pipe is noise for whoever reads it.
  const stdout = tty();
  if (!stdout) return;
  stdout.write("\x1b[?1000h\x1b[?1006h");
  sgrMouseEnabled = true;
}

/**
 * Give mouse reporting back.
 *
 * A no-op unless {@link enableSgrMouse} switched it on in this process, so a terminal that arrived
 * with a tracking mode already enabled (a `tmux` pane shared with something else) is left alone.
 * The report's own encoding is disabled first: leaving 1000 on while 1006 is off would switch the
 * terminal to the legacy 6-byte form for everyone else.
 */
export function disableSgrMouse(): void {
  if (!sgrMouseEnabled) return;
  sgrMouseEnabled = false;
  tty()?.write("\x1b[?1006l\x1b[?1000l");
}

/** Whether this process switched mouse reporting on and has not given it back yet. */
export function isSgrMouseEnabled(): boolean {
  return sgrMouseEnabled;
}

/**
 * Switch mouse reporting on and return its release.
 *
 * No `beginWheelSettle` here, unlike {@link claimWheelAsArrows}: the ticks in flight when this is
 * released were reported as mouse events, and those are inert text by the time the app sees them.
 * Nothing was translated into an arrow, so there is no tail to quarantine.
 */
export function claimSgrMouse(): () => void {
  enableSgrMouse();
  return disableSgrMouse;
}

/** The mouse-reporting half of the last-resort exit restore (see {@link wheelModeReleaseSequence}). */
export function mouseModeReleaseSequence(): string {
  return sgrMouseEnabled ? "\x1b[?1006l\x1b[?1000l" : "";
}

/** Drop the mouse-reporting mark without writing (host teardown after the release, tests). */
export function resetSgrMouse(): void {
  sgrMouseEnabled = false;
}

/** The stdout of a real TTY, or null in a browser host / piped output. */
function tty(): { write(chunk: string): void } | null {
  if (typeof process === "undefined") return null;
  const stdout = process.stdout;
  if (!stdout?.isTTY) return null;
  return stdout;
}

/**
 * `MY_AGENT_DISABLE_MOUSE=1` (or `true`) opts out of every terminal mode that claims the wheel.
 * Read here rather than by each caller so there is one answer per process, like `NO_COLOR`.
 */
function isMouseDisabledByEnv(): boolean {
  if (typeof process === "undefined") return false;
  const raw = process.env?.MY_AGENT_DISABLE_MOUSE?.trim().toLowerCase();
  if (!raw) return false;
  return raw !== "0" && raw !== "false";
}
