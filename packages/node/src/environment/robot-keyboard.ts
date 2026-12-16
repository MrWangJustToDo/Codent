/** Stateful keyboard events: Quartz needs held modifiers encoded on EVERY event, not only the first. */
import { assertPressable, resolvePress, robotModifier } from "./robot-keys.js";

import type { NodeComputerRobot } from "./computer.js";

export function createRobotKeyboard(robot: NodeComputerRobot, platform: string) {
  const held = new Set<string>();
  const modifiers = () => [...new Set([...held].map(robotModifier).filter((key): key is string => !!key))];

  const toggle = (key: string, down: boolean) => {
    const mapped = assertPressable(key);
    // Compute flags after the transition, including a modifier's own down/up transition.
    const next = new Set(held);
    if (down) next.add(mapped);
    else next.delete(mapped);
    const flags = [...new Set([...next].map(robotModifier).filter((value): value is string => !!value))];
    if (platform === "darwin") robot.keyToggle(mapped, down ? "down" : "up", flags);
    else robot.keyToggle(mapped, down ? "down" : "up");
    if (down) held.add(mapped);
    else held.delete(mapped);
  };

  return {
    keyDown: (key: string) => toggle(key, true),
    keyUp: (key: string) => toggle(key, false),
    press(keys: string[]) {
      const resolved = resolvePress(keys);
      const currentModifiers = modifiers();
      const flags =
        platform === "darwin"
          ? [...new Set([...currentModifiers, ...resolved.modifiers])]
          : resolved.modifiers.filter((modifier) => !currentModifiers.includes(modifier));
      // robotjs distinguishes an omitted argument from explicit undefined.
      if (flags.length) robot.keyTap(resolved.key, flags);
      else robot.keyTap(resolved.key);
    },
    async release() {
      for (const key of [...held].reverse()) {
        try {
          toggle(key, false);
        } catch {
          // Teardown must attempt every release, even when the backend refuses one.
        }
      }
    },
  };
}
