import { computerActionSchema } from "./actions.js";

import type { ComputerActionEntry, ComputerActionInput } from "./actions.js";

/**
 * Convert provider-native computer calls into Codent's portable batch shape.
 *
 * TanStack replaces the marked `computer` tool's wire schema for Responses and Anthropic, but keeps
 * the original execute function. This adapter is therefore the one boundary that must understand both
 * the portable batch (`{ actions: [...] }`) and provider-native single actions.
 */
export function normalizeComputerActionInput(input: unknown, cursor?: { x: number; y: number }): ComputerActionInput {
  if (!isRecord(input)) throw new Error("Computer input must be an object.");
  if ("action" in input && "actions" in input) throw new Error("unrecognized_keys: use action or actions, not both.");
  if ("pending_safety_checks" in input) {
    if (!Array.isArray(input.pending_safety_checks) || input.pending_safety_checks.length > 0) {
      throw new Error("Computer safety checks require explicit acknowledgement before execution.");
    }
  }
  if (Array.isArray(input.actions)) {
    const { pending_safety_checks: _checks, ...batch } = input;
    return computerActionSchema.parse({
      ...batch,
      actions: input.actions.map((entry: unknown) =>
        isRecord(entry) && "type" in entry ? normalizeOpenAIAction(entry) : entry
      ),
    });
  }

  if (isRecord(input.action)) return { actions: [normalizeOpenAIAction(input.action)] };
  if (typeof input.action === "string") {
    const normalized = normalizeAnthropicAction(input, cursor);
    return computerActionSchema.parse({
      actions: [
        {
          ...normalized,
          ...((input.key == null && input.text == null) ||
          ![
            "left_click",
            "right_click",
            "middle_click",
            "double_click",
            "triple_click",
            "scroll",
            "left_click_drag",
          ].includes(String(input.action))
            ? {}
            : {
                modifiers: parseNativeKeyText(
                  input.key != null ? stringField(input, "key") : stringField(input, "text")
                ),
              }),
        },
      ],
    });
  }

  throw new Error("Computer input must contain an action or actions array.");
}

function normalizeOpenAIAction(action: Record<string, unknown>): ComputerActionEntry {
  const normalized = normalizeOpenAIActionEntry(action);
  if (action.type !== "keypress" && action.keys !== undefined && action.keys !== null) {
    if (!Array.isArray(action.keys) || action.keys.some((key) => typeof key !== "string"))
      throw new Error("Native pointer keys must be an array of modifiers.");
    if (action.keys.length === 0) return normalized;
    return computerActionSchema.parse({
      actions: [{ ...normalized, modifiers: parseNativeKeyText(action.keys as string[]) }],
    }).actions[0]!;
  }
  return normalized;
}

function normalizeOpenAIActionEntry(action: Record<string, unknown>): ComputerActionEntry {
  const type = action.type;
  if (type === "screenshot") return { action: "wait", ms: 0 };
  if (type === "click")
    return { action: "click", x: numberField(action, "x"), y: numberField(action, "y"), button: buttonField(action) };
  if (type === "double_click") {
    return {
      action: "double_click",
      x: numberField(action, "x"),
      y: numberField(action, "y"),
      button: buttonField(action),
    };
  }
  if (type === "move") return { action: "move", x: numberField(action, "x"), y: numberField(action, "y") };
  if (type === "drag") {
    const path = action.path;
    if (!Array.isArray(path) || path.length < 2)
      throw new Error("Native computer drag needs at least two path points.");
    const points = path.map((entry: unknown) => {
      if (!isRecord(entry)) throw new Error("Native computer drag needs { x, y } path points.");
      return { x: numberField(entry, "x"), y: numberField(entry, "y") };
    });
    const first = points[0]!;
    const last = points[points.length - 1]!;
    return { action: "drag", x: first.x, y: first.y, to_x: last.x, to_y: last.y, path: points };
  }
  if (type === "keypress") {
    if (!Array.isArray(action.keys) || action.keys.some((key) => typeof key !== "string")) {
      throw new Error("Native computer keypress needs a keys array.");
    }
    return { action: "key", keys: parseNativeKeyText(action.keys as string[]) };
  }
  if (type === "type") return { action: "type", text: stringField(action, "text") };
  if (type === "scroll") {
    return {
      action: "scroll",
      x: numberField(action, "x"),
      y: numberField(action, "y"),
      delta_x: numberField(action, "scroll_x"),
      delta_y: numberField(action, "scroll_y"),
    };
  }
  if (type === "wait") return { action: "wait", ms: typeof action.ms === "number" ? action.ms : 1000 };
  throw new Error(`Unsupported native computer action: ${String(type)}`);
}

function normalizeAnthropicAction(
  input: Record<string, unknown>,
  cursor?: { x: number; y: number }
): ComputerActionEntry {
  const coordinateOrCursor = () => (input.coordinate == null && cursor ? cursor : point(input.coordinate));
  const action = input.action;
  if (action === "screenshot" || action === "cursor_position") return { action: "wait", ms: 0 };
  if (action === "left_click" || action === "right_click" || action === "middle_click" || action === "double_click") {
    const coordinate = coordinateOrCursor();
    const button = action === "right_click" ? "right" : action === "middle_click" ? "middle" : "left";
    return { action: action === "double_click" ? "double_click" : "click", x: coordinate.x, y: coordinate.y, button };
  }
  if (action === "mouse_move") {
    const coordinate = coordinateOrCursor();
    return { action: "move", x: coordinate.x, y: coordinate.y };
  }
  if (action === "triple_click") {
    const coordinate = coordinateOrCursor();
    return { action: "triple_click", x: coordinate.x, y: coordinate.y };
  }
  if (action === "scroll") {
    const coordinate = coordinateOrCursor();
    const amount = typeof input.scroll_amount === "number" ? input.scroll_amount : 1;
    if (!Number.isFinite(amount) || amount < 1) throw new Error("Anthropic scroll_amount must be a positive number.");
    const direction = input.scroll_direction;
    const delta = amount * 100;
    if (direction === "up" || direction === "down") {
      return {
        action: "scroll",
        x: coordinate.x,
        y: coordinate.y,
        delta_x: 0,
        delta_y: direction === "up" ? -delta : delta,
      };
    }
    if (direction === "left" || direction === "right") {
      return {
        action: "scroll",
        x: coordinate.x,
        y: coordinate.y,
        delta_x: direction === "left" ? -delta : delta,
        delta_y: 0,
      };
    }
    throw new Error(`Unsupported Anthropic scroll direction: ${String(direction)}`);
  }
  if (action === "left_click_drag") {
    const start = input.start_coordinate == null && cursor ? cursor : point(input.start_coordinate);
    const end = point(input.coordinate);
    return { action: "drag", x: start.x, y: start.y, to_x: end.x, to_y: end.y };
  }
  if (action === "left_mouse_down") return { action: "mouse_down", button: "left" };
  if (action === "left_mouse_up") return { action: "mouse_up", button: "left" };
  if (action === "hold_key")
    return {
      action: "hold_key",
      keys: parseNativeKeyText(stringField(input, "text")),
      ms: numberField(input, "duration") * 1000,
    };
  if (action === "wait")
    return { action: "wait", ms: typeof input.duration === "number" ? input.duration * 1000 : 1000 };
  if (action === "type") return { action: "type", text: stringField(input, "text") };
  if (action === "key")
    return {
      action: "key",
      keys: parseNativeKeyText(stringField(input, "text")),
      ...(input.repeat == null ? {} : { repeat: numberField(input, "repeat") }),
    };
  throw new Error(`Unsupported native Anthropic computer action: ${action}`);
}

export function needsComputerCursor(input: unknown): boolean {
  if (!isRecord(input) || typeof input.action !== "string") return false;
  if (input.action === "cursor_position") return true;
  if (input.action === "left_click_drag") return input.start_coordinate == null;
  return (
    ["left_click", "right_click", "middle_click", "double_click", "triple_click", "scroll"].includes(input.action) &&
    input.coordinate == null
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
function numberField(value: Record<string, unknown>, key: string): number {
  const result = value[key];
  if (typeof result !== "number" || !Number.isFinite(result))
    throw new Error(`Native computer action needs finite ${key}.`);
  return result;
}
function stringField(value: Record<string, unknown>, key: string): string {
  if (typeof value[key] !== "string") throw new Error(`Native computer action needs ${key}.`);
  return value[key] as string;
}
function point(value: unknown): { x: number; y: number } {
  if (
    !Array.isArray(value) ||
    value.length < 2 ||
    typeof value[0] !== "number" ||
    !Number.isFinite(value[0]) ||
    typeof value[1] !== "number" ||
    !Number.isFinite(value[1])
  ) {
    throw new Error("Native computer action needs a finite coordinate pair.");
  }
  return { x: value[0], y: value[1] };
}
function buttonField(value: Record<string, unknown>): "left" | "right" | "middle" {
  if (value.button === undefined || value.button === "left") return "left";
  if (value.button === "wheel") return "middle";
  if (value.button === "right" || value.button === "middle") return value.button;
  throw new Error(`Unsupported native mouse button: ${String(value.button)}`);
}
function parseNativeKeyText(keys: string[] | string): string[] {
  const parts = Array.isArray(keys) ? keys : keys.split("+");
  return parts.map((key) => {
    const normalized = key.trim().toUpperCase();
    return (
      {
        CTRL: "Control",
        CONTROL: "Control",
        CMD: "Meta",
        COMMAND: "Meta",
        META: "Meta",
        ALT: "Alt",
        SHIFT: "Shift",
        ENTER: "Enter",
        RETURN: "Enter",
        ESC: "Escape",
        ESCAPE: "Escape",
        SPACE: " ",
        TAB: "Tab",
        BACKSPACE: "Backspace",
        DELETE: "Delete",
        UP: "ArrowUp",
        DOWN: "ArrowDown",
        LEFT: "ArrowLeft",
        RIGHT: "ArrowRight",
      }[normalized] ?? key.trim()
    );
  });
}
