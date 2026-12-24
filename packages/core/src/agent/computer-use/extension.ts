/**
 * Built-in computer-use extension — a provider-agnostic view of, and hand on, the real screen.
 *
 * The host supplies screen and input primitives through `CoreEnv.computer`. Responses and Anthropic
 * adapters use the portable tool metadata to declare a native computer tool. Other adapters keep the
 * function-call schema. Both paths share the executor, input session and cleanup.
 *
 * The host capability and approval boundaries are shared by both protocols.
 *
 * - **Presence is the feature test.** `createNodeComputer()` returns `null` when the optional native
 *   addon is missing, there is no display server, or the OS refused the connection; bootstrap then
 *   never loads this extension, so a host that cannot see a screen advertises no screen tools.
 * - **Two tools, not one, because approval is per tool.** `needsApproval` is a static boolean in both
 *   the SDK and core's registry (a per-call predicate does not exist), so a single mixed tool could
 *   only be all-free or all-prompted. Splitting read (`computer_screenshot`) from write (`computer`)
 *   is what makes "looking is free, acting asks" expressible — and it also gives plan mode the right
 *   boundary for free, since the write tool declares `category: "edits"` and is withheld there.
 *
 * Screenshot history is capped (default 3, newest kept) by a message transformer: every action
 * returns a fresh screenshot, so without a cap a 20-step task would carry 20 full-screen images and
 * blow both the context window and the upload. The transformer is wire-only, so the session keeps
 * its full transcript and only the model's view is trimmed — see {@link capScreenshotHistory} for
 * what that trim costs a prefix cache, and `screenshotHistory: false` for the opt-out.
 */
import { z } from "zod";

import { COMPUTER_USE_TOOL_MARKER } from "../../models/types.js";
import { BUILTIN_EXTENSION_ORDER } from "../dispatch-order.js";
import { BUILTIN_EXTENSION_IDS } from "../extension/builtin-ids.js";
import { parseStringifiedMultimodalContent } from "../media/repair-stringified-multimodal.js";
import { BUILTIN_TOOL_NAMES } from "../tools/catalog/tool-names.js";
import { isProjectedModelContent } from "../tools/runtime/projected-model-content.js";

import { DEFAULT_SETTLE_MS, computerActionSchema, delay, performComputerAction } from "./actions.js";
import { ComputerInputSession } from "./input-session.js";
import { needsComputerCursor, normalizeComputerActionInput } from "./native-actions.js";
import { SCREENSHOT_MARKER, captureScreen, screenModelParts, type ScreenToolOutput } from "./screenshot.js";

import type { CoreEnvComputer, CoreEnvImageRegion } from "../../env";
import type { ExtensionAPI } from "../extension/types.js";
import type { ContentPart, ModelMessage } from "@tanstack/ai";

/** How many screenshots stay as images before older ones are replaced with a text stub. */
const DEFAULT_SCREENSHOT_HISTORY = 3;

/** Tool name of the read half (no approval); derived from the canonical built-in registry. */
export const COMPUTER_SCREENSHOT_TOOL = BUILTIN_TOOL_NAMES.computerScreenshot;
/** Tool name of the write half (approval required); derived from the canonical built-in registry. */
export const COMPUTER_ACTION_TOOL = BUILTIN_TOOL_NAMES.computerAction;

/** Text that replaces a screenshot image the model no longer needs to see again. */
const ELIDED_SCREENSHOT = `${SCREENSHOT_MARKER} (earlier screenshot removed to save context)`;

export interface ComputerUseExtensionConfig {
  /**
   * How many screenshots stay visible to the model. Older ones keep their text line and lose the
   * image. Default 3: enough to reason about "before, after, now", few enough that a long session
   * does not carry a wall of full-screen images.
   *
   * `false` removes the cap: every screenshot stays an image. This is the cache-optimal setting —
   * see {@link capScreenshotHistory} — at the cost of uploading one image per action on every later
   * call. Pick it only when a stable prompt prefix is worth more than that bandwidth.
   */
  screenshotHistory?: number | false;
  /** Delay after an action before the screenshot is taken, so the UI has settled. Default 800 ms. */
  settleMs?: number;
}

/**
 * Create the built-in computer-use extension for a host that can drive its screen.
 *
 * @example
 * // bootstrap: only when the host reports the capability
 * if (config.computerUse !== false && env.computer) {
 *   await extensionRunner.loadExtension(createComputerUseExtension(env.computer));
 * }
 */
export function createComputerUseExtension(
  computer: CoreEnvComputer,
  config: ComputerUseExtensionConfig = {}
): ExtensionAPI {
  // `false` is an explicit opt-out, not `NaN`: `Math.max(1, Math.trunc(NaN))` is still `NaN`, and
  // `slice(-NaN)` is `slice(0)` — the cap would silently keep EVERY screenshot instead of failing
  // loudly (which is now the documented meaning of `false`, so it must be spelled on purpose).
  const history: number | false =
    config.screenshotHistory === false
      ? false
      : Number.isFinite(config.screenshotHistory)
        ? Math.max(0, Math.trunc(config.screenshotHistory as number))
        : DEFAULT_SCREENSHOT_HISTORY;
  const settleMs = Number.isFinite(config.settleMs) ? Math.max(0, config.settleMs as number) : DEFAULT_SETTLE_MS;
  const { width, height } = computer.display;
  // What is TRUE at this boundary, and what is not: the host delivers a `display`-sized image, but a
  // provider may downscale it before the model sees it (a measured session saw 1280x800 arrive as
  // 1024x640 — the reason the node driver now fits its frame into 1024 wide, so the usual case has
  // nothing to convert). Saying "exactly the size of the screenshots you see" made the tool
  // description contradict its own result text, and the model alternated between two spaces.
  //
  // When a cap does bite, the factor's DIRECTION is the whole point: a reading in a 1024-wide image
  // of a 1280-wide screen must be MULTIPLIED by 1280/1024 (declared / seen, 1.25). "seen / declared"
  // is its inverse (0.8) and lands the click 20% short — `validate:computer-use` asserts the phrase
  // AND the absence of the inverse.
  const space =
    `The screen is ${width}x${height} pixels (the primary display on macOS/Windows), and every ` +
    `coordinate you send is a pixel in that ` +
    `space, with (0,0) at its top-left. A full screenshot may be downscaled before you see it: if ` +
    `the image is not ${width}x${height}, multiply what you measure by declared / seen (screen_x = ` +
    `reading_x * ${width} / image width, screen_y = reading_y * ${height} / image height).`;

  let inputSession: ComputerInputSession | undefined;
  let stopObservingTurn: (() => void) | undefined;
  return {
    id: BUILTIN_EXTENSION_IDS.computerUse,
    name: "Computer use",
    version: "1.0.0",
    description: "See and control the host's real screen: screenshots, mouse, keyboard.",
    order: BUILTIN_EXTENSION_ORDER,

    activate(ctx) {
      const session = new ComputerInputSession(computer);
      inputSession = session;
      stopObservingTurn = ctx.events.observe(
        "turn:start",
        (event) => {
          // Child events up-flow into the parent scope; they cannot unlock the parent's actions.
          if (event.agentId === ctx.agentId) session.beginModelTurn();
        },
        { replay: false }
      );
      ctx.registerTool({
        name: COMPUTER_SCREENSHOT_TOOL,
        description:
          `Take a screenshot of the host's screen and look at it. ${space} ` +
          `Use "zoom" to read small text at higher resolution — a zoom result states its own pixel size ` +
          `and the exact arithmetic to map a position back to screen coordinates; the coordinates you ` +
          `SEND stay in the ${width}x${height} screen space. ` +
          `This does not change anything on the screen.`,
        inputSchema: z.object({
          zoom: z
            .object({
              x: z.number().describe("Left edge, in screen pixels."),
              y: z.number().describe("Top edge, in screen pixels."),
              width: z.number().positive().describe("Region width, in screen pixels."),
              height: z.number().positive().describe("Region height, in screen pixels."),
            })
            .optional()
            .describe("Capture only this region, at full resolution."),
        }),
        timeoutMs: 20_000,
        present: {
          category: "reads",
          keepRow: true,
          text: (output) => (output as ScreenToolOutput | undefined)?.summary ?? "screenshot",
        },
        toModelOutput: ({ output }) =>
          isProjectedModelContent(output) ? output : screenModelParts(output as ScreenToolOutput),
        execute: (input, options) =>
          session.run(
            async (signal) => {
              const captured = await captureScreen(
                ctx.coreEnv,
                computer,
                (input as { zoom?: CoreEnvImageRegion }).zoom,
                signal
              );
              if (!captured) throw new Error("The screen could not be captured on this host.");
              return toToolOutput(captured, computer, captured.summary);
            },
            options.abortSignal,
            "screenshot"
          ),
      });

      ctx.registerTool({
        name: COMPUTER_ACTION_TOOL,
        description:
          `Control the host's real mouse and keyboard: ${computer.environment}. ${space} ` +
          `Coordinates are always in that screen space — never in a downscaled image. ` +
          `Each call returns a fresh screenshot of the result when the screen can be captured. ` +
          `Look before you act (${COMPUTER_SCREENSHOT_TOOL}), and prefer keyboard shortcuts over ` +
          `clicking coordinates when you can. ` +
          `Always use an actions array, even for one step: {"actions":[{"action":"click","x":10,"y":20}]}. ` +
          `Set modifiers on each modified gesture (Ctrl+click, Shift+click, Ctrl+scroll). ` +
          `Batch a sure sequence for one approval and one screenshot at the end. ` +
          `If a drag does not register, retry it with \`steps\` so the pointer travels. ` +
          `Typing is injected, not verified: the screenshot that comes back shows whether it landed. ` +
          `If an action fails, later computer actions from the same model turn are not executed; ` +
          `inspect the screen and decide again. ` +
          `If a name matches more than one target (a group chat and a contact called the same thing), ` +
          `ask the user which one before acting — guessing costs many actions to undo. ` +
          `Shell tools MAY not be able to launch or activate GUI apps on this host (a sandboxed ` +
          `shell has no GUI session), and this tool has no "open app" action either: use the ` +
          `desktop's own launcher (Cmd+Space on macOS; the Super / Win key on Linux / Windows), ` +
          `then type the app name — not run_command. ` +
          `If two attempts at the same coordinates — or two rounds of the same strategy — fail, change ` +
          `approach (keyboard, menu bar, scroll, search) instead of nudging the pointer. ` +
          `The user approves each call.`,
        inputSchema: computerActionSchema,
        // Static by design: the SDK's engine stamps the approval, so a per-action predicate cannot
        // exist. This is why looking and acting are two tools.
        needsApproval: true,
        // Above the batch budget (`MAX_BATCH_WAIT_MS` 20 s) plus the actions themselves: a timeout
        // here does not just fail the call, it can strand a held modifier or button mid-sequence.
        timeoutMs: 60_000,
        present: {
          category: "edits",
          text: (output) => (output as ScreenToolOutput | undefined)?.summary ?? "screen action",
        },
        toModelOutput: ({ output }) =>
          isProjectedModelContent(output) ? output : screenModelParts(output as ScreenToolOutput),
        // The portable marker is consumed by TanStack's OpenAI Responses and Anthropic adapters. They
        // replace only the wire schema; the execute function remains ours and normalizes native input.
        metadata: {
          __kind: COMPUTER_USE_TOOL_MARKER,
          display: { width, height },
          environment: computer.environment,
          capabilities: computer.capabilities,
        },
        execute: (input, options) =>
          session.run(async (signal) => {
            if (typeof input === "object" && input !== null && "action" in input && input.action === "zoom") {
              const { region } = z
                .object({
                  region: z.tuple([z.number(), z.number(), z.number(), z.number()]),
                })
                .parse(input);
              const [x, y, right, bottom] = region;
              if (right <= x || bottom <= y) throw new Error("Native zoom needs a non-empty region.");
              const captured = await captureScreen(
                ctx.coreEnv,
                computer,
                { x, y, width: right - x, height: bottom - y },
                signal
              );
              if (!captured) throw new Error("The screen could not be captured on this host.");
              return toToolOutput(captured, computer, captured.summary);
            }
            const cursor =
              needsComputerCursor(input) && computer.cursorPosition
                ? await computer.cursorPosition({ signal })
                : undefined;
            const summary = await performComputerAction(
              computer,
              normalizeComputerActionInput(input, cursor),
              signal,
              session.held
            );
            // Keep the gesture, repaint wait and its screenshot inside the same device-wide lock.
            await delay(settleMs, signal);
            const captured = await captureScreen(ctx.coreEnv, computer, undefined, signal);
            const joined = captured ? `${summary} — ${captured.summary}` : summary;
            return captured
              ? toToolOutput(captured, computer, joined)
              : { summary: joined, display: computer.display, environment: computer.environment };
          }, options.abortSignal),
      });

      ctx.registerMessageTransformer((c) => capScreenshotHistory(c.messages, history, c.modelHasVision));
    },
    deactivate: () => {
      stopObservingTurn?.();
      stopObservingTurn = undefined;
      return inputSession?.dispose();
    },
  };
}

/** Shape one capture as tool output (what `present.text` reads and `toModelOutput` projects). */
function toToolOutput(
  captured: {
    summary: string;
    base64: string;
    mimeType: string;
    image?: { width: number; height: number };
    scale?: number;
    region?: CoreEnvImageRegion;
  },
  computer: CoreEnvComputer,
  summary: string
): ScreenToolOutput {
  // `image` / `scale` come from the capture (computed once there) and are present only when the
  // attached image could actually be measured. An unmeasurable zoom carries neither, so the text
  // falls back to the conservative "do not use this image's pixels" instead of claiming 1:1.
  return {
    summary,
    display: computer.display,
    environment: computer.environment,
    base64: captured.base64,
    mimeType: captured.mimeType,
    ...(captured.image ? { image: captured.image } : {}),
    ...(captured.scale !== undefined ? { scale: captured.scale } : {}),
    ...(captured.region ? { region: captured.region } : {}),
  };
}

// ============================================================================
// Screenshot budget
// ============================================================================

/**
 * Keep the newest `history` screenshots and blind the older ones.
 *
 * Identification is by the text marker our own projection writes, not by tool-call id: the wire is
 * rebuilt from the persisted transcript on resume, where an id set held in memory is empty and every
 * old screenshot would be re-sent at full size.
 *
 * **What this costs, and why it is still the right boundary.** This is a WIRE transform: the durable
 * transcript keeps every image (persistence reads the channel, not this array), so history is never
 * edited on disk. But the provider's prompt cache is prefix-based, and dropping an image changes the
 * bytes of a message that was already sent — the cache misses from that message onward. Any bounded
 * image policy has that cost; keeping the OLDEST kept message as the one that changes is the
 * minimum-damage placement, because the invalidated suffix is exactly the images still on screen.
 *
 * Anthropic's reference computer-use demo does the same (`only_n_most_recent_images`, default 3).
 * The alternatives that avoid the rewrite entirely are provider-side: server-held conversation state
 * (OpenAI's `previous_response_id`, where old screenshots are simply never re-sent) or context
 * editing that clears old tool results on the provider. Neither survives a wire rebuilt from a local
 * transcript, which is what makes this plugin work across providers. `screenshotHistory: false` is
 * the escape hatch for a host that prefers a byte-stable prefix over the bandwidth of keeping them.
 */
export function capScreenshotHistory(
  messages: ModelMessage[],
  history: number | false,
  modelHasVision: boolean
): ModelMessage[] {
  // No cap, and the model can see: the wire stays append-only, so every call re-sends the exact
  // prefix it sent before. A vision-less model still gets every screenshot blinded below (an image
  // it cannot read is pure payload), so this early return is only for the model that can use them.
  if (history === false && modelHasVision) return messages;

  const ours: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const content = readParts(messages[i]);
    if (content && isScreenshotContent(content)) ours.push(i);
  }
  if (ours.length === 0) return messages;

  // `history > 0`, not `slice(-history)`: `slice(-0)` is `slice(0)`, so a configured 0 (keep none)
  // would keep ALL of them. A vision-less model keeps none whatever the budget says — an image it
  // cannot read is pure payload.
  const keep = new Set(modelHasVision && history !== false && history > 0 ? ours.slice(-history) : []);
  const screenshotIndexes = new Set(ours);
  let changed = false;
  const next = messages.map((message, index) => {
    if (!screenshotIndexes.has(index)) return message;
    if (keep.has(index)) return message;
    changed = true;
    return stripMessageImages(message);
  });
  return changed ? next : messages;
}

/** The parts of a tool message, whether they arrived as an array or as TanStack's JSON string. */
function readParts(message: ModelMessage): ContentPart[] | null {
  if (message.role !== "tool") return null;
  const { content } = message;
  if (Array.isArray(content)) return content as ContentPart[];
  if (typeof content === "string") {
    const parsed = parseStringifiedMultimodalContent(content);
    return parsed ? (parsed as unknown as ContentPart[]) : null;
  }
  return null;
}

function isScreenshotContent(parts: ContentPart[]): boolean {
  return parts.some(
    (part) =>
      part?.type === "text" &&
      typeof (part as { content?: unknown }).content === "string" &&
      ((part as { content: string }).content.startsWith(SCREENSHOT_MARKER) ||
        (part as { content: string }).content === ELIDED_SCREENSHOT)
  );
}

/**
 * Drop the images from a screenshot result, keeping its text line.
 *
 * Memoized so the transform does not re-decode every already-elided tool payload (`readParts` →
 * `JSON.parse` of a full JPEG-in-JSON string) and re-encode it on every model call: ~5 MB of parse
 * per call in a 50-screenshot session, plus a second chance to drift the prefix by a byte.
 *
 * The input message object is NOT a stable key: `message-transform` clones the whole wire
 * (`cloneModelMessage`) before each transformer, so object identity is fresh every call. The
 * tool-call id is not a key either: provider ids are request-scoped and reused (`call_0`), and this
 * cache is process-wide — keying by id alone served an old call's text line to a new call. The key
 * is id + a 64-bit content hash (+ length), and only the ELIDED message is stored: keeping the
 * source would pin up to 256 full base64 payloads for the process life.
 */
const MAX_ELIDED_SCREENSHOTS = 256;
// Only the ELIDED message is stored: keeping the source content pinned up to 256 full base64
// payloads for the process life (the array/string content is compared through the digest key
// instead, which is what also makes array-shaped content hit the cache — the transformer clones
// that array before each call, so identity comparison always missed).
const elidedByScreenshot = new Map<string, ModelMessage>();

/** Two independent 32-bit FNV-style accumulators: a collision needs both to agree. */
function hashContent(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ code, 16777619);
    h2 = Math.imul(h2 ^ code, 2246822519);
  }
  return `${h1 >>> 0}:${h2 >>> 0}`;
}

function screenshotMemoKey(message: ModelMessage): string | undefined {
  if (message.role !== "tool") return undefined;
  const id = message.toolCallId ?? "";
  // Non-content fields are part of the identity: a reused `call_0` with the same text but a
  // different name/error must not borrow the other message's row fields.
  const meta = `${message.name ?? ""}\u0000${String((message as { error?: unknown }).error ?? "")}`;
  const content = message.content;
  if (typeof content === "string") return `${id}\u0000${meta}\u0000s${content.length}\u0000${hashContent(content)}`;
  if (Array.isArray(content)) {
    // Only the parts that SURVIVE elision matter (text), plus the shape: hashing image payloads
    // would re-cost the very parse this cache avoids, and two different screenshots elide to the
    // same text line anyway.
    const parts = content as ContentPart[];
    const signature = parts
      .map((part) => {
        if (part?.type === "image") return "i";
        if (part?.type === "text") return `t${String((part as { content?: unknown }).content ?? "")}`;
        return `?${String(part?.type)}`;
      })
      .join("\u0001");
    return `${id}\u0000${meta}\u0000a${parts.length}\u0000${hashContent(signature)}`;
  }
  return `${id}\u0000${meta}\u0000${typeof content}`;
}

/** Cheap image-presence probe: avoids re-parsing a string payload that is already elided. */
function contentHasImage(content: ModelMessage["content"]): boolean {
  if (Array.isArray(content)) return content.some((part) => part?.type === "image");
  if (typeof content === "string") {
    return content.includes('"type":"image"') || content.includes('"type": "image"');
  }
  return false;
}

function stripMessageImages(message: ModelMessage): ModelMessage {
  // Already blinded (or not a screenshot shape): return the message ITSELF, preserving identity
  // and bytes — that is what the prefix cache compares.
  if (!contentHasImage(message.content)) return message;

  const key = screenshotMemoKey(message);
  if (key === undefined) return elideMessageImages(message);

  const cached = elidedByScreenshot.get(key);
  if (cached) {
    // Touch for LRU eviction order.
    elidedByScreenshot.delete(key);
    elidedByScreenshot.set(key, cached);
    return cached;
  }

  const elided = elideMessageImages(message);
  elidedByScreenshot.set(key, elided);
  if (elidedByScreenshot.size > MAX_ELIDED_SCREENSHOTS) {
    const oldest = elidedByScreenshot.keys().next().value;
    if (oldest !== undefined) elidedByScreenshot.delete(oldest);
  }
  return elided;
}

function elideMessageImages(message: ModelMessage): ModelMessage {
  const parts = readParts(message);
  // Not a content shape we understand, or nothing left to drop (already blinded): return the
  // message ITSELF. Re-serializing a message that was already sent is a needless chance to change
  // its bytes, and those bytes are the cache key.
  if (!parts || !parts.some((part) => part?.type === "image")) return message;

  const kept = parts.filter((part) => part?.type !== "image");
  const hasElision = kept.some(
    (part) => part?.type === "text" && (part as { content?: unknown }).content === ELIDED_SCREENSHOT
  );
  const next: ContentPart[] = hasElision ? kept : [...kept, { type: "text", content: ELIDED_SCREENSHOT }];
  // The content KEEPS ITS FORM: string `tool` content stays a string (that is the only shape Chat
  // Completions accepts, and an array here would hand the adapter something it must re-stringify),
  // while an array stays an array.
  const content = typeof message.content === "string" ? JSON.stringify(next) : next;
  return { ...message, content } as ModelMessage;
}
