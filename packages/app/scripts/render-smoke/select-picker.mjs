/** The shared selector has no subscription: the caller owns scope and activation. */
import { createElement } from "@my-react/react";

import { SelectListView } from "./dist/components/SelectList.mjs";
import { InputScopeProvider } from "./dist/context/input-scope-context.mjs";
import { useMainInput, useWorkspacePanelInput } from "./dist/hooks/input/index.mjs";
import { useSelectPicker } from "./dist/hooks/use-select-picker.mjs";

export async function runSelectPickerScopeSmoke({ FakeStdout, fakeStdin, settle, frameLines, record, render }) {
  const stdout = new FakeStdout();
  const stdin = fakeStdin();
  const selected = [];
  let cancellations = 0;
  const options = [
    { label: "Alpha", value: "a" },
    { label: "Bravo", value: "b" },
  ];
  const Picker = ({ active }) => {
    const picker = useSelectPicker({
      options,
      onSelect: (option) => selected.push(option.value),
      onCancel: () => {
        cancellations += 1;
      },
    });
    useWorkspacePanelInput(picker.handleInput, { when: active });
    // Keep stdin drained while the picker is inactive, as another owning screen/step would.
    // With no subscriber the fake Readable buffers the keys and replays them on activation.
    useMainInput(() => {});
    useWorkspacePanelInput(() => {}, { when: !active });
    return createElement(SelectListView, { options, selectedIndex: picker.selectedIndex });
  };
  const screen = (scope, active) =>
    createElement(InputScopeProvider, { value: scope }, createElement(Picker, { active }));
  const instance = render(screen("main", true), { stdout, stdin, exitOnCtrlC: false, patchConsole: false });
  const cursor = () => frameLines(stdout).find((line) => /^\s*>/.test(line)) ?? "";
  const send = async (key) => {
    stdin.push(key);
    await settle(100);
  };
  try {
    await settle(150);
    await send("\u001b[B");
    await send("\r");
    record(
      "a shared picker never subscribes itself to main input",
      /Alpha/.test(cursor()) && selected.length === 0,
      {}
    );

    instance.rerender(screen("workspace", false));
    await settle(100);
    await send("\u001b[B");
    record("the caller can disable picker input", /Alpha/.test(cursor()), {});

    instance.rerender(screen("workspace", true));
    await settle(100);
    await send("\u001b[B");
    record("a workspace-scoped caller can drive the shared picker", /Bravo/.test(cursor()), {});
    await send("\r");
    record("workspace selection submits exactly once", selected.length === 1 && selected[0] === "b", { selected });
    await send("\u001b");
    record("workspace selection delegates cancellation", cancellations === 1, { cancellations });
  } finally {
    instance.unmount();
  }
}
