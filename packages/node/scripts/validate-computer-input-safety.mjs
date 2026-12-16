/** Regression coverage for cancellation and native event arguments; injected robot ONLY. */
import assert from "node:assert/strict";

import { createNodeComputer } from "../dist/index.mjs";

function fixture(platform = "darwin", options = {}) {
  const calls = [];
  const robot = {
    getScreenSize: () => ({ width: 1280, height: 800 }),
    moveMouse: (...args) => calls.push(["move", ...args]),
    mouseClick: (...args) => calls.push(["click", ...args]),
    mouseToggle: (...args) => calls.push(["button", ...args]),
    keyToggle: (...args) => calls.push(["toggle", ...args]),
    keyTap: (...args) => calls.push(["tap", ...args]),
  };
  return { calls, robot, computer: createNodeComputer({ robot, platform, ...options }) };
}

{
  const { calls, computer } = fixture();
  await computer.keyDown("Control");
  await computer.keyDown("Shift");
  await computer.keyDown("a");
  await computer.keyUp("a");
  await computer.keyUp("Shift");
  await computer.press(["b"]);
  await computer.keyUp("Control");
  await computer.press(["Escape"]);
  assert.deepEqual(calls, [
    ["toggle", "control", "down", ["control"]],
    ["toggle", "shift", "down", ["control", "shift"]],
    ["toggle", "a", "down", ["control", "shift"]],
    ["toggle", "a", "up", ["control", "shift"]],
    ["toggle", "shift", "up", ["control"]],
    ["tap", "b", ["control"]],
    ["toggle", "control", "up", []],
    ["tap", "escape"],
  ]);
}

{
  const { calls, computer } = fixture();
  await assert.rejects(computer.click(10, 10, { count: 3 }), /cannot encode a native triple click/);
  assert.deepEqual(calls, [], "unsupported click count must not move or click");
  await computer.click(10, 10, { count: 2 });
  assert.deepEqual(calls.at(-1), ["click", "left", true]);
  for (const platform of ["linux", "win32"]) {
    const f = fixture(platform);
    await f.computer.click(10, 10, { count: 3 });
    assert.equal(f.calls.filter(([kind]) => kind === "click").length, 3);
    await f.computer.keyDown("Control");
    assert.deepEqual(
      f.calls.at(-1),
      ["toggle", "control", "down"],
      "other native backends retain their physical-key semantics"
    );
    await f.computer.press(["b"]);
    assert.deepEqual(f.calls.at(-1), ["tap", "b"], "do not re-synthesize and release a held physical modifier");
    await f.computer.press(["Control", "b"]);
    assert.deepEqual(
      f.calls.at(-1),
      ["tap", "b"],
      "an explicit chord must not release the already held modifier either"
    );
  }
}

{
  const cancel = new AbortController();
  const { calls, computer } = fixture("darwin", {
    writePasteboard: async () => {
      cancel.abort();
    },
  });
  await assert.rejects(computer.type("中文", { signal: cancel.signal }), /abort/i);
  assert.deepEqual(calls, [], "a resolved clipboard write must not paste after cancellation");
}

{
  const { calls, computer } = fixture();
  await computer.mouseDown("left");
  await computer.keyDown("Meta");
  calls.length = 0;
  await computer.destroy();
  assert.deepEqual(calls, [
    ["button", "up", "left"],
    ["toggle", "command", "up", []],
  ]);
  calls.length = 0;
  await computer.destroy();
  assert.deepEqual(calls, [], "destroy is idempotent");
}

{
  const cancel = new AbortController();
  const { computer, robot } = fixture();
  robot.screen = {
    capture: () => {
      cancel.abort();
      throw cancel.signal.reason;
    },
  };
  await assert.rejects(computer.screenshot({ signal: cancel.signal }), /abort/i);
}

console.log("validate:computer-input-safety ok");
