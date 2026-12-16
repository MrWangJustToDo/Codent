/** Platform-specific text injection and its cancellation budget; no clipboard access at import time. */
import { errorMessage, toError, truncateText } from "@codent/core";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

import type { NodeComputerRobot } from "./computer.js";

/** Does this text contain a code point robotjs' Linux path would truncate? */
function hasNonAscii(text: string): boolean {
  for (const char of text) {
    if ((char.codePointAt(0) ?? 0) > 0x7f) return true;
  }
  return false;
}

/** Outside the BMP: the 16-bit key paths on macOS/Windows cannot carry these. */
function hasAstral(text: string): boolean {
  for (const char of text) {
    if ((char.codePointAt(0) ?? 0) > 0xffff) return true;
  }
  return false;
}

/** `xdotool type` remaps keysyms per character, so it types what robotjs cannot. */
const XDOTOOL_TYPE_TIMEOUT_MS = 15_000;

/**
 * Gap between injected characters.
 *
 * Not a delay for its own sake, and the same reason core uses `REPEAT_KEY_GAP_MS` for `repeat`: the
 * window server coalesces key events posted back-to-back, so an unpaced burst loses characters while
 * every call reports success. A measured session typed "WeChat" into Spotlight and delivered
 * nothing — the Return that followed opened the empty-query Tips article — while the non-ASCII path
 * (one pasteboard write plus a single Cmd+V) arrived first time.
 *
 * The backend's `typeString` is the unpaced case by construction: it calls `typeStringDelayed(str, 0)`
 * and `mspc = 60000 / cpm` is then 0, so its per-character `microsleep` never runs (robotjs
 * `keypress.c:295` and `:324`). `typeStringDelayed` with a real rate is the paced spelling, and 12 ms
 * is the gap `REPEAT_KEY_GAP_MS` picked for the same reason — the backend's own keyboard delay plus
 * one event's flight time.
 */
const TYPE_CHAR_GAP_MS = 12;

/** {@link TYPE_CHAR_GAP_MS} in the addon's unit: characters per minute. */
const TYPE_CHARACTERS_PER_MINUTE = Math.round(60_000 / TYPE_CHAR_GAP_MS);

/**
 * How long the addon's own paced typing may hold the event loop in ONE call.
 *
 * `typeStringDelayed` is a single synchronous call: it sleeps `TYPE_CHAR_GAP_MS` per character with the
 * loop held, and it never looks at the abort signal. A paragraph paced that way is fine (a few
 * seconds); 5,000 characters would hold the process for a minute — past the action tool's 60 s
 * timeout, so the call would be reported as failed while the native loop kept typing, and Esc would
 * do nothing. Above this budget {@link typePaced} paces the characters itself, one at a time, so an
 * abort lands between two of them.
 *
 * The budget is time, not a character limit: the point is how long the loop is held, and the per-char
 * cost is what turns one into the other.
 */
const MAX_BLOCKING_TYPE_MS = 4_000;

/** Characters the addon may pace without giving the loop back (see {@link MAX_BLOCKING_TYPE_MS}). */
const MAX_BLOCKING_TYPE_CHARS = Math.floor(MAX_BLOCKING_TYPE_MS / TYPE_CHAR_GAP_MS);

/** `setTimeout` as a promise that rejects on abort, so a paced burst stops when the call is cancelled. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(toError(signal.reason, "Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(toError(signal?.reason, "Aborted"));
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Type `text` so the window server sees separate keystrokes (see {@link TYPE_CHAR_GAP_MS}).
 *
 * Short text goes to the addon's own paced spelling: one call, no per-character hop through JS. Long
 * text is paced from here instead — that call blocks the loop for `characters × TYPE_CHAR_GAP_MS`
 * with no way to stop it, and text long enough to matter is exactly where the action tool's timeout
 * and the user's Esc both have to land in the middle (see {@link MAX_BLOCKING_TYPE_MS}).
 */
export async function typePaced(robot: NodeComputerRobot, text: string, signal?: AbortSignal): Promise<void> {
  if (robot.typeStringDelayed && text.length <= MAX_BLOCKING_TYPE_CHARS) {
    robot.typeStringDelayed(text, TYPE_CHARACTERS_PER_MINUTE);
    return;
  }
  // One character per call: `typeString` posts a single `unicodeTap` and sleeps nothing
  // (`keypress.c`), so the gap between characters is ours to enforce — and to interrupt.
  let first = true;
  for (const char of text) {
    if (!first) await sleep(TYPE_CHAR_GAP_MS, signal);
    first = false;
    signal?.throwIfAborted();
    robot.typeString(char);
  }
}

/** A pasteboard write talks to the window server; a hung one must not hang the turn. */
const PASTEBOARD_TIMEOUT_MS = 5_000;

const execFileAsync = promisify(execFile);

/**
 * True when the X11 character path would type the wrong character.
 *
 * `typeString` maps a character to a keysym and then to a keycode WITHOUT the Shift level: `!` is
 * the `1` key, `@` the `2` key, and `"` has no mapping at all. Letters (with `isupper` adding Shift),
 * digits, space, tab and newline are safe; every other printable ASCII character is not.
 */
function hasNonAlnumAscii(text: string): boolean {
  return /[^A-Za-z0-9 \t\n]/.test(text);
}

/** The channel that types `text` correctly on `platform`. */
export type TypeChannel = NonAsciiTypeChannel;

export function typeChannel(platform: string, text: string): TypeChannel {
  if (platform === "linux") return hasNonAscii(text) || hasNonAlnumAscii(text) ? "xdotool" : "typeString";
  // macOS/Windows spell ASCII out correctly; only non-ASCII needs the platform channel (pasteboard on
  // macOS, Unicode injection or the astral refusal on Windows).
  return hasNonAscii(text) ? nonAsciiTypeChannel(platform, text) : "typeString";
}

/**
 * Which channel carries non-ASCII text on `platform`.
 *
 * Pure, so the matrix is assertable on any host: the key-event path is what the IME intercepts, and
 * only macOS is in that situation — Windows' `typeString` injects Unicode directly and Linux has
 * xdotool. `refuse` is the astral case on a keyboard-only platform (a 16-bit code unit would type a
 * different character).
 */
export type NonAsciiTypeChannel = "xdotool" | "pasteboard" | "typeString" | "refuse";

export function nonAsciiTypeChannel(platform: string, text: string): NonAsciiTypeChannel {
  if (platform === "linux") return "xdotool";
  if (platform === "darwin") return "pasteboard";
  return hasAstral(text) ? "refuse" : "typeString";
}

/**
 * macOS: write the text to the pasteboard, then paste it with Cmd+V.
 *
 * This is the ONLY reliable channel for CJK and emoji on macOS. `typeString` posts key events, and a
 * focused field with an IME swallows them: a measured session typed "王恒" and the field received
 * "王" — the second character went into the composition window and was dropped. The pasteboard is
 * one text run, so the field receives the whole string and no composition is involved.
 *
 * `pbcopy` is driven from THIS process, not `run_command`: the command tool runs inside the OS
 * sandbox, where the same write failed (`printf '王恒' | pbcopy` → rc=1) because the sandboxed
 * process cannot reach the GUI session's pasteboard server.
 *
 * It REPLACES the user's clipboard content. Restoring it afterwards would be a race (the target app
 * reads the pasteboard asynchronously, and a restore that lands first pastes the wrong text), so the
 * clobber is accepted and documented rather than papered over.
 */
export function copyToMacPasteboard(text: string, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let flushed = false;
    let exitCode: number | null | undefined;
    let stderr = "";
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };
    // Both conditions: the write reaching the OS *and* a clean exit. `close(0)` alone can arrive
    // before a slow stdin flush, which would paste an empty/old clipboard and report success.
    const maybeSettle = () => {
      if (exitCode === undefined || !flushed) return;
      settle(
        exitCode === 0
          ? undefined
          : new Error(`pbcopy exited with code ${exitCode}${stderr.trim() ? `: ${stderr.trim()}` : ""}`)
      );
    };
    const child = spawn("pbcopy", [], {
      // stderr is kept: a refused pasteboard server only shows up there, and "code 1" alone is not
      // something the model (or the user) can act on.
      stdio: ["pipe", "ignore", "pipe"],
      ...(signal ? { signal } : {}),
    });
    const timer = setTimeout(() => {
      child.kill();
      settle(new Error(`pbcopy did not finish within ${PASTEBOARD_TIMEOUT_MS}ms`));
    }, PASTEBOARD_TIMEOUT_MS);
    child.once("error", (error) => settle(error));
    child.stderr?.on("data", (chunk) => {
      if (stderr.length < 2_000) stderr += String(chunk);
    });
    // EPIPE when pbcopy exits early (denied, a broken pasteboard): report it instead of an
    // unhandled stream error.
    child.stdin?.on("error", (error) => settle(error));
    child.stdin?.end(text, () => {
      flushed = true;
      maybeSettle();
    });
    child.once("close", (code) => {
      exitCode = code;
      maybeSettle();
    });
  });
}

export async function typeViaPasteboard(
  robot: Pick<NodeComputerRobot, "keyTap">,
  write: (text: string, signal?: AbortSignal) => Promise<void>,
  text: string,
  signal?: AbortSignal
): Promise<void> {
  try {
    await write(text, signal);
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new Error(
      `Cannot type non-ASCII text on macOS: writing the pasteboard failed (${errorMessage(err)}). ` +
        `The keyboard path cannot carry it — the field's IME swallows injected characters — so the ` +
        `text has to go through the pasteboard, and nothing else can reach it.`
    );
  }
  // ONE event with the Command flag attached. Two separate events (`command` down, then `v` down)
  // send `v` with flags=0 on macOS — `CGEventSetFlags` is set from the argument, defaulting to none —
  // so the field received a literal "v" instead of a paste.
  signal?.throwIfAborted();
  robot.keyTap("v", "command");
}

/**
 * Type non-ASCII text on Linux through `xdotool`, or fail with an explanation.
 *
 * Failing loudly is the point: robotjs would type a plausible-looking ASCII string instead, and a
 * model that sees the wrong text appear has no way to tell which layer mangled it. `xdotool` is the
 * same tool Anthropic's reference computer tool uses, and it is an ordinary package (`apt install
 * xdotool`), so the message names the install instead of asking the user to debug.
 *
 * Async on purpose: `spawnSync` would block the event loop for the whole typing burst (SSE
 * keepalives, the transcript) and could not be interrupted by an abort.
 */
export async function typeViaXdotool(text: string, signal?: AbortSignal): Promise<void> {
  try {
    // `--clearmodifiers` releases and re-presses whatever is held (xdotool synthesizes the restore),
    // so a held Control does not turn "h" into backspace mid-word. `--` keeps text that starts with
    // "-" from being parsed as an option.
    await execFileAsync("xdotool", ["type", "--clearmodifiers", "--delay", "12", "--", text], {
      timeout: XDOTOOL_TYPE_TIMEOUT_MS,
      windowsHide: true,
      ...(signal ? { signal } : {}),
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    const reason = code === "ENOENT" ? "xdotool is not installed" : errorMessage(err);
    throw new Error(
      `Cannot type "${truncateText(text, 12)}" on Linux/X11: ${reason}. The bundled input library ` +
        `loses Shift symbols and non-ASCII characters there; install xdotool (e.g. ` +
        `\`sudo apt install xdotool\`) to type this text, or type it some other way.`
    );
  }
}
