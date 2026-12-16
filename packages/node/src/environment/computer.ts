/**
 * Native screen + input control for `CoreEnv.computer` (`@codent/node`).
 *
 * The whole capability is one lazily loaded native addon — `@jitsi/robotjs`, whose N-API prebuilds
 * cover linux-x64/arm64, darwin (universal) and win32. It is an **optional** dependency: the probe
 * below runs once at env creation and returns `null` when the addon is missing, when there is no
 * display server (headless CI, a container without `DISPLAY`), or when the OS refuses the connection.
 * `createNodeEnv` then simply omits `env.computer`, so the computer-use extension registers nothing —
 * no degraded half-mode in which the model clicks into a void.
 *
 * Everything here is synchronous (robotjs is), and every failure at CALL time degrades to a thrown
 * `Error` inside the tool, which the model can read — not a crash of the agent loop.
 *
 * Platform notes the user has to know:
 * - macOS: the app running Node needs **Accessibility** (input) and **Screen Recording** (capture).
 *   Screen Recording is detectable (an all-black frame, warned about once); Accessibility is NOT —
 *   the display still reports a size and clicks are dropped by the OS without an error.
 *   A process WITHOUT the permission still reads `getScreenSize` / `getMousePos` / `screenshot`
 *   perfectly, so an experiment run from a plain shell looks like "the addon is broken" (the pointer
 *   never moves). Run such an experiment inside the host process that actually holds the permission.
 *   The adapter maps display space into whatever `getScreenSize()` reports. `capture()` returns the
 *   backing store (2x on a Retina panel); `moveMouse` / `scrollMouse` / `getMousePos` use the
 *   backend's pointer space. These agree on a 1x display; a HiDPI display needs verification, since
 *   the backend reads its size from `CGDisplayPixelsWide` (pixels) while Quartz pointer coordinates
 *   are points.
 * - Linux: needs X11. Wayland reports a screen but refuses injection, so `getScreenSize()` is the
 *   probe that decides presence here too.
 */
import { truncateText } from "@codent/core";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

import { encodeScreenPng } from "./png.js";
import { createRobotKeyboard } from "./robot-keyboard.js";
import { resolvePress } from "./robot-keys.js";
import { copyToMacPasteboard, typeChannel, typePaced, typeViaPasteboard, typeViaXdotool } from "./robot-typing.js";

import type { ScreenBitmap } from "./png.js";
import type {
  CoreEnvComputer,
  CoreEnvComputerActionOptions,
  CoreEnvComputerEnvironment,
  CoreEnvImageRegion,
  CoreEnvMouseButton,
} from "@codent/core";

/** The slice of `@jitsi/robotjs` this adapter uses. */
export interface NodeComputerRobot {
  getScreenSize(): { width: number; height: number };
  getMousePos(): { x: number; y: number };
  moveMouse(x: number, y: number): void;
  /**
   * Move the pointer as a DRAG: the same destination, a different event type.
   *
   * robotjs posts `kCGEventLeftMouseDragged` here and `kCGEventMouseMoved` in `moveMouse`. That
   * distinction is the whole gesture: an app that inspects the event type (canvas editors, native
   * drag-and-drop, anything that asks "is a button down?") ignores a plain move, so a "drag" built
   * out of `moveMouse` looks like the pointer teleporting and drops nothing. Required — every
   * platform build of the addon exports it. Linux and Windows fall back to a plain move inside the
   * addon (`mouse.c`), so this primitive is where macOS gets a real drag and nothing regresses
   * elsewhere.
   *
   * The third argument is the addon's, not the typing's: `@jitsi/robotjs@0.6.24` ships an
   * `index.d.ts` that declares `dragMouse(x, y)` alone, while `robotjs.cc` accepts 2–3 arguments and
   * reads the button from the third. Do not trim the call to match the published typings — that
   * silently turns a right-button drag into a left one.
   */
  dragMouse(x: number, y: number, button?: string): void;
  mouseClick(button?: string, double?: boolean): void;
  mouseToggle(down?: string, button?: string): void;
  scrollMouse(x: number, y: number): void;
  keyToggle(key: string, down: string, modifiers?: string[]): void;
  /**
   * Press `key` with `modifier` attached as the event's flags.
   *
   * The optional third argument carries the event's modifier flags. On macOS the backend defaults
   * these to zero, so held keys must be tracked and their flags attached on each down/up event.
   */
  keyTap(key: string, modifier?: string | string[]): void;
  typeString(text: string): void;
  /**
   * The paced spelling of {@link typeString}: `cpm` is characters per MINUTE, and the addon sleeps
   * `60000 / cpm` ms after each character. `typeString` calls this with `cpm = 0`, which means no
   * sleep at all — see {@link TYPE_CHAR_GAP_MS}.
   */
  typeStringDelayed?(text: string, cpm: number): void;
  /** Linux only: which X display to talk to. Absent on other platforms' builds. */
  setXDisplayName?(name: string): void;
  screen: {
    capture: (x?: number, y?: number, width?: number, height?: number) => ScreenBitmap;
  };
}

export interface CreateNodeComputerOptions {
  /**
   * Model-facing screen size. Defaults to the real screen scaled down to fit
   * {@linkMAX_DISPLAY}; screenshots are captured at the real size and box-filtered down to this.
   */
  display?: { width: number; height: number };
  /** The robot that drives the machine. Defaults to a lazily required `@jitsi/robotjs`. */
  robot?: NodeComputerRobot;
  /**
   * The platform whose INPUT semantics to use. Defaults to `process.platform`.
   *
   * Exposed because the capability is host-supplied (a host may drive another machine's screen) and
   * because the non-ASCII typing channel differs per platform — the matrix is only assertable on a
   * Linux CI if the branch is reachable.
   *
   * It changes typing / scroll units / the reported `environment` only. Presence probing still follows
   * the RUNNING OS, because the native addon is built for it: a host that emulates another platform
   * must still provide a `robot`.
   */
  platform?: NodeJS.Platform;
  /** Writes text to the pasteboard for macOS `type`. Defaults to `pbcopy`. */
  writePasteboard?: (text: string, signal?: AbortSignal) => Promise<void>;
}

/**
 * The model-facing frame.
 *
 * The WIDTH is the cap vision pipelines actually apply: a 1280-wide frame was being downscaled to
 * 1024 before the model saw it (a measured session), so the extra 256 columns bought nothing while
 * forcing a seen/declared conversion on every coordinate. Declaring what is delivered removes that
 * conversion; the rule stays in the result text as the fallback for a provider with a different cap.
 *
 * Height stays 800 so the aspect follows the real screen: 1440x900 → 1024x640, 1920x1080 → 1024x576.
 * The cost is the other direction: a provider that WOULD have delivered 1280 now gets 20% less
 * detail. A host that knows its model's cap can pass `display` and override this.
 */
const MAX_DISPLAY = { width: 1024, height: 800 };

function toRobotButton(button: CoreEnvMouseButton) {
  if (button === "back" || button === "forward") {
    throw new Error(`This computer has no "${button}" mouse button.`);
  }
  return button;
}

function currentEnvironment(platform: string): CoreEnvComputerEnvironment {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "mac";
  return "linux";
}

/**
 * robotjs scrolls in pixels on macOS, in whole wheel notches on Linux, and in 120 units per notch on
 * Windows — passing pixels straight through made Linux scroll ~100x too far.
 */
function scrollUnits(pixels: number, platform: string) {
  if (pixels === 0 || platform === "darwin") return pixels;
  const notches = pixels / 100;
  if (platform === "win32") return Math.round(notches * 120);
  return Math.sign(pixels) * Math.max(1, Math.round(Math.abs(notches)));
}

function fitDisplay(screen: { width: number; height: number }) {
  const scale = Math.min(1, MAX_DISPLAY.width / screen.width, MAX_DISPLAY.height / screen.height);
  return { width: Math.round(screen.width * scale), height: Math.round(screen.height * scale) };
}

/** A zoom may be larger than the fit-to-display frame (it exists to read detail) but not unbounded. */
const MAX_ZOOM_PX = 1568;

/** Keep an aspect-correct width under `max`; never upscales. */
function fitWidth(bitmap: ScreenBitmap, max: number) {
  const width = Math.min(bitmap.width, max);
  return { width, height: Math.max(1, Math.round((bitmap.height * width) / bitmap.width)) };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

/** Smallest overridden display: below this the screenshot is unreadable and every click collapses. */
const MIN_DISPLAY = 64;

/**
 * The display size to report, from a caller-supplied override when it is sane.
 *
 * A zero/negative/fractional override used to divide by zero (`Infinity` coordinates, which robotjs
 * truncates to 0) or make the PNG encoder throw — an options-validation bug that only shows up as
 * "clicks land in the corner". The override is also bounded at both ends: it is the input to the PNG
 * encoder, so a terabyte frame asked it to allocate terabytes and a 1x1 frame collapsed every click
 * onto (0,0).
 */
function normalizeDisplay(
  requested: { width: number; height: number } | undefined,
  screen: { width: number; height: number }
) {
  if (requested && Number.isInteger(requested.width) && Number.isInteger(requested.height)) {
    // Bounded: the model-facing frame is the input to the PNG encoder, so `{width: 1e6}` asked it to
    // allocate terabytes, and `{width: 1}` collapsed every click onto (0,0).
    const maxWidth = MAX_DISPLAY.width * 4;
    const maxHeight = MAX_DISPLAY.height * 4;
    if (
      requested.width >= MIN_DISPLAY &&
      requested.height >= MIN_DISPLAY &&
      requested.width <= maxWidth &&
      requested.height <= maxHeight
    ) {
      return requested;
    }
  }
  return fitDisplay(screen);
}

/** The live screen size, for callers that must not use a size cached at creation time. */
function currentScreenSize(robot: NodeComputerRobot): { width: number; height: number } | null {
  try {
    const size = robot.getScreenSize();
    return size.width > 0 && size.height > 0 ? size : null;
  } catch {
    return null;
  }
}

/** Require the optional addon at probe time (not at module load) so a missing binary cannot throw. */
function loadRobot(): NodeComputerRobot {
  return createRequire(import.meta.url)("@jitsi/robotjs") as NodeComputerRobot;
}

/**
 * Is there a display server this addon could possibly talk to?
 *
 * `@jitsi/robotjs` is X11-only on Linux, so an absent `DISPLAY` is final — and it must be checked
 * BEFORE the addon loads. The failure mode is not an exception: with no display, `getScreenSize()`
 * dereferences a NULL `Display*` inside the addon and takes the whole process down, so a headless
 * `codent` would die at startup for merely creating its env.
 */
function hasDisplayServer(): boolean {
  if (process.platform === "darwin" || process.platform === "win32") return true;
  return Boolean(process.env.DISPLAY);
}

/** Load the addon in a child and report `WIDTHxHEIGHT`; never returns for a broken display. */
const PROBE_SCRIPT = `
const robot = require(process.argv[1]);
if (process.argv[2] && robot.setXDisplayName) robot.setXDisplayName(process.argv[2]);
const size = robot.getScreenSize();
process.stdout.write(Math.round(size.width) + "x" + Math.round(size.height));
`;

/** A hung X server should cost one startup, not the session. */
const PROBE_TIMEOUT_MS = 5_000;

/**
 * Ask a **child process** whether this machine really has a usable screen.
 *
 * The probe exists because a claimed-but-broken display (stale `DISPLAY=:0` from an ssh session, a
 * stopped X server, Wayland without XWayland) makes the addon's own calls crash the host process
 * rather than throw: nothing on this side can catch that, so presence has to be decided somewhere
 * allowed to die. Same reasoning as the isolate driver's subprocess probe.
 *
 * Memoized per process: the answer is a property of the machine, and a host that builds several envs
 * (ACP builds three) would otherwise pay one blocking subprocess each time.
 */
let probedScreen: { width: number; height: number } | null | undefined;

function probeScreenSize(): { width: number; height: number } | null {
  if (probedScreen !== undefined) return probedScreen;
  probedScreen = runScreenProbe();
  return probedScreen;
}

function runScreenProbe(): { width: number; height: number } | null {
  try {
    const entry = createRequire(import.meta.url).resolve("@jitsi/robotjs");
    const display = process.env.DISPLAY;
    const result = spawnSync(
      process.execPath,
      display ? ["-e", PROBE_SCRIPT, entry, display] : ["-e", PROBE_SCRIPT, entry],
      { encoding: "utf8", timeout: PROBE_TIMEOUT_MS, windowsHide: true }
    );
    if (result.status !== 0) return null;
    const match = /^(\d+)x(\d+)$/.exec((result.stdout ?? "").trim());
    if (!match) return null;
    return { width: Number(match[1]), height: Number(match[2]) };
  } catch {
    return null;
  }
}

/**
 * Point the addon at the display the environment actually names.
 *
 * `XGetMainDisplay()` opens a hardcoded `":0.0"` FIRST and only falls back to `XOpenDisplay(NULL)`
 * (i.e. `$DISPLAY`) when that fails, so on a machine running more than one X server — `DISPLAY=:1`,
 * `ssh -X` (`localhost:10.0`), a nested session — a working `:0.0` silently wins and every capture
 * and click lands on the OTHER screen. Nothing errors; the model just acts on the wrong desktop.
 */
function applyDisplayName(robot: NodeComputerRobot): void {
  if (process.platform !== "linux" || !robot.setXDisplayName) return;
  const display = process.env.DISPLAY;
  if (display) robot.setXDisplayName(display);
}

/**
 * Collapse a capture to a display-sized PNG, warning once when it looks like no pixels arrived.
 *
 * An all-black frame is the one capture failure the host cannot see otherwise: it is a VALID PNG, so
 * the model gets a black rectangle and starts guessing. On macOS it is almost always the missing
 * Screen Recording permission (the OS returns black rather than failing); a locked or asleep display
 * looks identical, which is why the message names both.
 *
 * Only full-screen captures are judged: a dark region zoomed on purpose is legitimate, and the
 * process-wide "warned" flag means one false positive would silence the real warning forever.
 */
function encodeCapture(bitmap: ScreenBitmap, width: number, height: number): Uint8Array {
  return encodeScreenPng(bitmap, width, height);
}

/** Reported once per process: a permission problem repeated per screenshot drowns the log. */
let warnedBlankCapture = false;

/** Sample the frame (cheaply) and report the first all-black capture of this process. */
function warnIfBlank(bitmap: ScreenBitmap): void {
  if (warnedBlankCapture) return;
  const { image, bytesPerPixel } = bitmap;
  const total = bitmap.width * bitmap.height;
  // Every 97th pixel on a real frame: a desktop always has non-black UI somewhere, so a sample is
  // enough and a full scan of a 4K frame on every screenshot is not. Small frames are scanned
  // whole — with the stride they would only ever look at pixel 0.
  const stride = total > 4096 ? 97 : 1;
  for (let i = 0; i < total; i += stride) {
    const offset = i * bytesPerPixel;
    if ((image[offset] ?? 0) > 4 || (image[offset + 1] ?? 0) > 4 || (image[offset + 2] ?? 0) > 4) return;
  }
  warnedBlankCapture = true;
  console.warn(
    "[node] screen capture returned an all-black image. On macOS this means the app running codent " +
      "lacks the Screen Recording permission (System Settings → Privacy & Security → Screen Recording); " +
      "a locked or asleep display looks the same. Screen control may not work until this is granted."
  );
}

/**
 * Create the native computer capability, or `null` when this host cannot drive a screen.
 *
 * **Presence is the capability.** `null` covers every unusable host with one answer — addon not
 * installed, no `DISPLAY`/Wayland session, macOS permission refused — because a partially working
 * screen is worse than none: the model cannot tell a lost click from a slow page.
 */
export function createNodeComputer(options: CreateNodeComputerOptions = {}): CoreEnvComputer | null {
  const platform = options.platform ?? process.platform;
  const writePasteboard = options.writePasteboard ?? copyToMacPasteboard;
  let robot: NodeComputerRobot;
  let screen: { width: number; height: number };

  if (options.robot) {
    // An injected robot IS the host's answer; the probe below only asks about the real machine.
    robot = options.robot;
    try {
      screen = robot.getScreenSize();
    } catch {
      return null;
    }
  } else {
    if (!hasDisplayServer()) return null;
    try {
      // Requiring the addon is safe even without a display; only CALLING into it dereferences the
      // `Display*`, which is why the Linux probe below runs in a child.
      robot = loadRobot();
      applyDisplayName(robot);
    } catch {
      return null;
    }
    if (process.platform === "linux") {
      const probed = probeScreenSize();
      if (!probed) return null;
      screen = probed;
    } else {
      // macOS/Windows return a size or throw, so a subprocess would only add startup latency.
      try {
        screen = robot.getScreenSize();
      } catch {
        return null;
      }
    }
  }

  if (!(screen.width > 0) || !(screen.height > 0)) return null;

  const display = normalizeDisplay(options.display, screen);
  const keyboard = createRobotKeyboard(robot, platform);
  const heldButtons = new Set<CoreEnvMouseButton>();

  /**
   * The screen size to map coordinates against, read per call.
   *
   * `display` is FIXED (the model's coordinate space and the tool text must not move), and every
   * capture is re-fitted into it — so the image the model looks at always matches `display`. The
   * mapping must therefore follow the LIVE screen: after an undock, a resolution change or a
   * display-scaling change the capture adapts, but a size cached at creation does not, and every
   * click lands at `cached / real` of the point the model picked (half the distance for 1080p → 4K).
   */
  const liveScreen = () => currentScreenSize(robot) ?? screen;

  /** Model display point → real screen point. */
  const toScreen = (x: number, y: number, live: { width: number; height: number } = liveScreen()) => ({
    x: Math.round((x * live.width) / display.width),
    y: Math.round((y * live.height) / display.height),
  });
  /**
   * Real screen point → model display point.
   *
   * Clamped: a screen whose size is not a multiple of `display` (a 2880-wide Retina panel and a
   * 1024-wide display) maps the last pixel to `display.width` after rounding, and the model would be
   * told the pointer sits outside the frame it is looking at.
   */
  const toDisplay = (x: number, y: number, live: { width: number; height: number } = liveScreen()) => ({
    x: clamp(Math.round((x * display.width) / live.width), 0, display.width - 1),
    y: clamp(Math.round((y * display.height) / live.height), 0, display.height - 1),
  });

  const moveTo = (x: number, y: number, live: { width: number; height: number } = liveScreen()) => {
    const point = toScreen(x, y, live);
    // The tool already rejects a point outside `display`, but a screen that SHRANK since creation can
    // map an in-display point past the live edge. The OS would clamp it or drop the move, and the
    // click would then land at the previous pointer position; clamp here instead.
    robot.moveMouse(clamp(point.x, 0, live.width - 1), clamp(point.y, 0, live.height - 1));
  };

  /**
   * The same mapping as {@link moveTo}, but posted as a drag event.
   *
   * `robot.moveMouse` posts `kCGEventMouseMoved`; a canvas editor watches the event TYPE to decide
   * "is a stroke in progress?", so a drag built out of plain moves draws nothing on macOS even
   * though it reports success. `dragMouse` posts `kCGEventLeftMouseDragged` (or the right/other
   * variant), which is what the application is waiting for.
   */
  const dragTo = (
    x: number,
    y: number,
    button: CoreEnvMouseButton,
    live: { width: number; height: number } = liveScreen()
  ) => {
    const point = toScreen(x, y, live);
    robot.dragMouse(clamp(point.x, 0, live.width - 1), clamp(point.y, 0, live.height - 1), toRobotButton(button));
  };

  const captureFull = (signal?: AbortSignal) => {
    const bitmap = robot.screen.capture();
    signal?.throwIfAborted();
    // Only a full frame is judged: a deliberately dark region (a zoom) is not a permission problem.
    warnIfBlank(bitmap);
    return encodeCapture(bitmap, display.width, display.height);
  };

  return {
    display,
    environment: currentEnvironment(platform),
    // robotjs can target a region (`screen.capture(x, y, w, h)`), so zoom and cursor position are
    // real here rather than left for the model to approximate.
    capabilities: { zoom: true, cursorPosition: true },

    async screenshot(options?: CoreEnvComputerActionOptions) {
      options?.signal?.throwIfAborted();
      try {
        const bytes = captureFull(options?.signal);
        options?.signal?.throwIfAborted();
        return bytes;
      } catch (error) {
        if (options?.signal?.aborted) throw error;
        return null;
      }
    },

    async zoom(region: CoreEnvImageRegion, options?: CoreEnvComputerActionOptions) {
      options?.signal?.throwIfAborted();
      // Re-read the screen: a laptop that changed resolution (or unplugged a monitor) would
      // otherwise be clamped against the old size and robotjs can crash on an out-of-range capture.
      // The SAME live size maps the region — mixing it with the cached one (clamp live, convert
      // cached) magnified a region the model never asked for.
      const live = liveScreen();
      const start = toScreen(region.x, region.y, live);
      const end = toScreen(region.x + region.width, region.y + region.height, live);
      // robotjs does not validate the region and can crash Node on out-of-screen bounds.
      const x = clamp(start.x, 0, live.width - 1);
      const y = clamp(start.y, 0, live.height - 1);
      const width = Math.max(1, Math.min(end.x, live.width) - x);
      const height = Math.max(1, Math.min(end.y, live.height) - y);
      try {
        const bitmap = robot.screen.capture(x, y, width, height);
        // Detail, not full resolution for its own sake: an uncapped region is re-encoded at 4K and
        // then re-compressed by the tool anyway, which costs hundreds of ms for pixels nobody sees.
        const target = fitWidth(bitmap, MAX_ZOOM_PX);
        options?.signal?.throwIfAborted();
        const bytes = encodeCapture(bitmap, target.width, target.height);
        options?.signal?.throwIfAborted();
        return bytes;
      } catch (error) {
        if (options?.signal?.aborted) throw error;
        return null;
      }
    },

    async cursorPosition(options?: CoreEnvComputerActionOptions) {
      options?.signal?.throwIfAborted();
      const position = robot.getMousePos();
      return toDisplay(position.x, position.y);
    },

    async click(x, y, clickOptions) {
      clickOptions?.signal?.throwIfAborted();
      const button = toRobotButton(clickOptions?.button ?? "left");
      const count = Math.max(1, Math.trunc(clickOptions?.count ?? 1));
      if (platform === "darwin" && count > 2) {
        throw new Error("This macOS backend cannot encode a native triple click. Use keyboard selection instead.");
      }
      moveTo(x, y);
      if (count === 2) robot.mouseClick(button, true);
      else for (let i = 0; i < count; i++) robot.mouseClick(button);
    },

    async move(x, y, moveOptions) {
      moveOptions?.signal?.throwIfAborted();
      moveTo(x, y);
    },

    // The drag-event sibling of `move`. Present so a stroke/drag is posted as a real drag rather than
    // as moves that happen to occur while a button is held.
    async dragMove(x, y, button, dragOptions) {
      dragOptions?.signal?.throwIfAborted();
      dragTo(x, y, button);
    },

    async mouseDown(button, downOptions) {
      downOptions?.signal?.throwIfAborted();
      robot.mouseToggle("down", toRobotButton(button));
      heldButtons.add(button);
    },

    // No signal: releasing must happen even when the action that pressed aborted.
    async mouseUp(button) {
      robot.mouseToggle("up", toRobotButton(button));
      heldButtons.delete(button);
    },

    async scroll(x, y, deltaX, deltaY, scrollOptions) {
      scrollOptions?.signal?.throwIfAborted();
      const live = liveScreen();
      moveTo(x, y, live);
      // macOS scrolls in PIXELS, so a display-space delta must become screen pixels. Linux and
      // Windows scroll in whole wheel notches — LOGICAL units that already describe the gesture:
      // scaling them by the display ratio made the same `delta_y: 100` scroll three times further on
      // a 4K screen than on a 1080p one (same logical desktop, same gesture).
      const delta = platform === "darwin" ? toScreen(deltaX, deltaY, live) : { x: deltaX, y: deltaY };
      // robotjs scrolls right and down for NEGATIVE values.
      robot.scrollMouse(scrollUnits(-delta.x, platform), scrollUnits(-delta.y, platform));
    },

    async keyDown(key, keyOptions) {
      keyOptions?.signal?.throwIfAborted();
      keyboard.keyDown(key);
    },

    // No signal, for the same reason as `mouseUp`.
    async keyUp(key) {
      keyboard.keyUp(key);
    },

    async press(keys, pressOptions) {
      pressOptions?.signal?.throwIfAborted();
      keyboard.press(keys);
    },

    // Core asks this for every `key` / `hold_key` entry of a batch before the first step runs. It
    // shares `resolvePress` with `press`, so "would fail" and "fails" cannot disagree.
    validatePress(keys) {
      resolvePress(keys);
    },

    async destroy() {
      for (const button of [...heldButtons]) {
        try {
          robot.mouseToggle("up", toRobotButton(button));
          heldButtons.delete(button);
        } catch {
          // Attempt the remaining releases even if the backend refuses one.
        }
      }
      await keyboard.release();
    },

    async type(text, typeOptions) {
      typeOptions?.signal?.throwIfAborted();
      // The X11 path maps a character to a keysym/keycode and LOSES the Shift level (`!` arrives as
      // `1`, `"` as no key at all), and casts code points to a single `char` (CJK/emoji truncated).
      // Linux therefore sends anything outside plain letters/digits/space/tab/newline through
      // xdotool. macOS/Windows spell BMP text out correctly, but a focused IME swallows injected
      // characters on macOS (a measured "王恒" arrived as "王"), so macOS routes non-ASCII through the
      // pasteboard; both keyboard paths truncate an astral code point (a 16-bit `UniChar` / `wScan`),
      // so Windows refuses astral text rather than typing a glyph.
      const channel = typeChannel(platform, text);
      if (channel === "xdotool") {
        await typeViaXdotool(text, typeOptions?.signal);
        return;
      }
      if (channel === "pasteboard") {
        await typeViaPasteboard(robot, writePasteboard, text, typeOptions?.signal);
        return;
      }
      if (channel === "refuse") {
        throw new Error(
          `Cannot type "${truncateText(text, 12)}" with the native input backend on ${platform}: ` +
            `it truncates characters outside the Basic Multilingual Plane (emoji), which would type ` +
            `the wrong character. Type ASCII/BMP text instead, or paste it.`
        );
      }
      // Paced, not `typeString`: the unpaced call posts every character with no sleep between them
      // and the window server drops some (see `typePaced` / {@link TYPE_CHAR_GAP_MS}).
      await typePaced(robot, text, typeOptions?.signal);
    },
  } satisfies CoreEnvComputer;
}
