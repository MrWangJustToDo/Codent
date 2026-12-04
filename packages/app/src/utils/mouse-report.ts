/**
 * Mouse reports in the app's input stream.
 *
 * The workspace panel claims mouse reporting for as long as it owns the screen
 * (`alternate-screen.ts`), so the wheel and clicks arrive as escape sequences instead of keys.
 * `@my-react/react-terminal` has no mouse parser: it hands the sequence to every input listener as
 * *text*, with the leading `ESC` stripped — so a tick that lands while the chat input is active gets
 * typed into the prompt as `[<64;37;19M`. Two places recognise the shapes for that reason: the
 * single input call site drops them before any surface sees them, and the workspace panel decodes the
 * wheel where the wheel means something.
 *
 * Both encodings are decoded. SGR (mode 1006, `ESC [ < b ; col ; row M`) is what a modern terminal
 * answers with; the legacy X10 form (`ESC [ M` + three offset bytes) is what one that ignores
 * `?1006h` keeps sending. Decoding the legacy form is the difference between a preview that still
 * scrolls on such a terminal and one that is merely inert.
 *
 * Kept pure and standalone so the shapes can be asserted without a terminal.
 */

/** One decoded mouse report, in either encoding. */
export interface MouseReport {
  /**
   * Button/axis code: 0-2 press, 3 release (legacy only), 64/65 wheel up/down, 66/67 wheel
   * left/right. Modifier bits (4 shift, 8 meta, 16 ctrl) ride along and are masked where they
   * matter.
   */
  button: number;
  /** 1-based column. */
  column: number;
  /** 1-based row. */
  row: number;
  /** `true` for a release (`m` in SGR, button code 3 in X10). */
  release: boolean;
}

/** `ESC [ < button ; column ; row M|m` — one report. */
const SGR_ONE_RE = /^\[<(\d+);(\d+);(\d+)([Mm])$/;

/**
 * One or more reports in a single read.
 *
 * A fast spin delivers several notches per read event, and the renderer hands the whole chunk to the
 * handler as one string. Anchored at both ends on purpose: a chunk that *starts* with a report and
 * then carries a real key must not have that key swallowed with it.
 */
const SGR_CHUNK_RE = /^(?:\[<\d+;\d+;\d+[Mm])+$/;

/** The legacy encoding: `ESC [ M` followed by exactly three offset bytes, possibly repeated. */
const X10_CHUNK_RE = /^(?:\[M[\s\S]{3})+$/;

/** Every report anywhere in the input (scanning, for a chunk that carries more than one). */
const SGR_SCAN_RE = /\[<(\d+);(\d+);(\d+)([Mm])/g;
const X10_SCAN_RE = /\[M([\s\S])([\s\S])([\s\S])/g;

/**
 * A report cut short by a read boundary (`ESC [ < 6`).
 *
 * Only the SGR form is guessed at: its own syntax (`[<` and digits and `;`) is not something a person
 * types, while the legacy form's first two bytes are `[M` — a fragment filter there would eat real
 * input. A split legacy report is a single read's worth of bad luck rather than a rule.
 */
const SGR_PREFIX_RE = /^\[<[\d;]*$/;

/**
 * The input with **every** `ESC` removed.
 *
 * Not just the leading one, which is the mistake that let the burst case through: the renderer strips
 * exactly one `ESC` (the first byte of the chunk), while a chunk carrying several reports still has
 * one in front of each of the others
 * (`ESC[<64M ESC[<64M` → `[<64M ESC[<64M`). Every shape check below runs on the stripped body, so a
 * repeated report and a single one are the same thing here.
 */
function stripEscapes(input: string): string {
  return input.includes("\u001b") ? input.replaceAll("\u001b", "") : input;
}

/**
 * Decode one mouse report, or `null` when the input is not one.
 *
 * @example
 * parseMouseReport("[<64;10;5M"); // { button: 64, column: 10, row: 5, release: false }
 * parseMouseReport("[M`!!");      // the same wheel-up notch in the legacy encoding
 * parseMouseReport("r");          // null — a key
 */
export function parseMouseReport(input: string): MouseReport | null {
  const body = stripEscapes(input);
  const sgr = SGR_ONE_RE.exec(body);
  if (sgr) {
    const [, button, column, row, terminator] = sgr;
    if (button === undefined || column === undefined || row === undefined) return null;
    return { button: Number(button), column: Number(column), row: Number(row), release: terminator === "m" };
  }
  // Legacy: `[M` plus three bytes whose low 5 bits are the payload (0x20 is the offset every X10
  // report adds), so the same wheel-up notch arrives as button 64 either way.
  if (body.length === 5 && body.startsWith("[M")) {
    const button = body.charCodeAt(2) - 32;
    if (button < 0) return null;
    return { button, column: body.charCodeAt(3) - 32, row: body.charCodeAt(4) - 32, release: button === 3 };
  }
  return null;
}

/**
 * Every report in the input, in order — one per notch, however many arrived in this read.
 *
 * Decoding all of them matters: a fast wheel spin puts several notches in one chunk, and the panel
 * paces them (`contentRows`), so a burst moves the preview at the panel's rate instead of being
 * collapsed into a single step or, worse, dropped as unrecognisable.
 *
 * @example
 * parseMouseReports("ESC[<64;1;1M ESC[<64;1;1M").length; // 2
 */
export function parseMouseReports(input: string): MouseReport[] {
  const body = stripEscapes(input);
  const reports: MouseReport[] = [];
  for (const match of body.matchAll(SGR_SCAN_RE)) {
    const [, button, column, row, terminator] = match;
    if (button === undefined || column === undefined || row === undefined) continue;
    reports.push({ button: Number(button), column: Number(column), row: Number(row), release: terminator === "m" });
  }
  if (reports.length > 0) return reports;
  for (const match of body.matchAll(X10_SCAN_RE)) {
    const button = (match[1]?.charCodeAt(0) ?? 0) - 32;
    if (button < 0) continue;
    reports.push({
      button,
      column: (match[2]?.charCodeAt(0) ?? 0) - 32,
      row: (match[3]?.charCodeAt(0) ?? 0) - 32,
      release: button === 3,
    });
  }
  return reports;
}

/** Whether the input is one or more mouse reports, in either encoding. */
export function isMouseReport(input: string): boolean {
  const body = stripEscapes(input);
  return SGR_CHUNK_RE.test(body) || X10_CHUNK_RE.test(body);
}

/** Whether the input is the beginning of an SGR report whose tail has not arrived yet. */
export function isIncompleteMouseReport(input: string): boolean {
  return SGR_PREFIX_RE.test(stripEscapes(input));
}

/**
 * Whether a read could be the *remainder* of a report that was split across two reads (`;19M`, `M`).
 *
 * Deliberately narrow: digits, separators and the terminator, nothing else. A split report is the
 * only thing this ever gets asked about, and the cost of a false positive is a swallowed keystroke.
 */
export function isMouseReportTail(input: string): boolean {
  return /^[\d;]*[Mm]?$/.test(input) && input.length > 0;
}

/**
 * Which way the wheel turned, or `null` for anything else (a click, a release, a move).
 *
 * Bit 64 marks the wheel; the low two bits say which one (0 up, 1 down, 2 left, 3 right), and the
 * modifier bits above them do not change that.
 *
 * @example
 * wheelDirection(parseMouseReport("[<64;1;1M")!); // "up"
 * wheelDirection(parseMouseReport("[<65;1;1M")!); // "down"
 * wheelDirection(parseMouseReport("[<0;1;1M")!);  // null — a left click
 */
export function wheelDirection(report: MouseReport): "up" | "down" | "left" | "right" | null {
  if ((report.button & 64) === 0) return null;
  const axis = report.button & 3;
  return axis === 0 ? "up" : axis === 1 ? "down" : axis === 2 ? "left" : "right";
}
