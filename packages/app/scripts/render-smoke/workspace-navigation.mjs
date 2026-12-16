/** Mounted regression: real workspace input must consume every key in a bracket-only stdin read. */
import { createElement } from "@my-react/react";
import { render, useStdin } from "@my-react/react-terminal";

import { WorkspaceFileMode } from "./dist/components/WorkspaceFileMode.mjs";
import { CoreEnvProvider } from "./dist/context/core-env-context.mjs";
import { InputScopeProvider } from "./dist/context/input-scope-context.mjs";
import { useSize } from "./dist/hooks/use-size.mjs";
import { useWorkspacePanel } from "./dist/hooks/use-workspace-panel.mjs";

export async function runWorkspaceNavigationSmoke({ FakeStdout, fakeStdin, settle, frameLines, record }) {
  const rootPath = "/ws-jump-smoke";
  const files = ["a.txt", "b.txt", "c.txt", "d.txt"];
  const fullPath = (name) => `${rootPath}/${name}`;
  const env = {
    rootPath,
    fs: {
      readdir: async () => files.map((name) => ({ name, type: "file", path: fullPath(name) })),
      readFile: async (path) => `CURRENT ${path}\n`,
    },
    runCommand: async (command) => {
      let stdout = "";
      if (command === "git status --porcelain -z --untracked-files=all") {
        stdout = files.map((name) => ` M ${name}\0`).join("");
      } else if (command === "git ls-files -z --cached --others --exclude-standard") {
        stdout = files.join("\0");
      } else if (command.startsWith("git show HEAD:")) {
        stdout = "PREVIOUS content\n";
      }
      return { stdout, stderr: "", exitCode: 0 };
    },
  };
  const actions = useWorkspacePanel.getActions();
  let inputEmitter;
  const Screen = () => {
    inputEmitter = useStdin().internal_eventEmitter;
    return createElement(
      CoreEnvProvider,
      { value: env },
      createElement(InputScopeProvider, { value: "workspace" }, createElement(WorkspaceFileMode))
    );
  };
  const stdout = new FakeStdout();
  const stdin = fakeStdin();
  useSize.getActions().setState({ columns: stdout.columns, rows: stdout.rows });
  actions.open();
  actions.selectFile(fullPath(files[0]), { focus: false });
  const instance = render(createElement(Screen), { stdout, stdin, exitOnCtrlC: false, patchConsole: false });
  const selection = () => useWorkspacePanel.getReadonlyState().selectedPath;
  try {
    await settle(300);
    // A single key also proves the async git read and workspace input subscription are ready.
    stdin.push("]");
    await settle(150);
    record("workspace bracket smoke is ready", selection() === fullPath("b.txt"), { selected: selection() });

    for (const mode of ["preview", "diff"]) {
      actions.setMode(mode);
      for (const focus of ["tree", "preview"]) {
        for (const [input, expected] of [
          ["]]", "c.txt"],
          ["[[", "c.txt"],
          ["]][", "b.txt"],
          ["[]]", "b.txt"],
          ["]]]]", "a.txt"],
        ]) {
          actions.selectFile(fullPath("a.txt"));
          actions.setPaneFocus(focus);
          await settle(100);
          stdin.push(input);
          await settle(150);
          const state = useWorkspacePanel.getReadonlyState();
          const frame = frameLines(stdout).join("\n");
          record(
            `workspace ${mode}/${focus} consumes bracket burst ${input}`,
            state.selectedPath === fullPath(expected) && state.mode === mode && state.paneFocus === "preview",
            { selected: state.selectedPath, mode: state.mode, focus: state.paneFocus }
          );
          record(`workspace ${mode} paints burst target ${expected}`, frame.includes(`CURRENT ${fullPath(expected)}`), {
            expected,
          });
        }
      }
    }

    // Separate input events can share a render's closure too. Each must read the latest store value.
    actions.selectFile(fullPath("a.txt"));
    await settle(100);
    inputEmitter.emit("input", "]");
    inputEmitter.emit("input", "]");
    record("workspace adjacent input events accumulate before repaint", selection() === fullPath("c.txt"), {
      selected: selection(),
    });
    await settle(150);

    for (const input of ["]x]", "[<64;1;1M", "[<64", "\u001b[93;3u", "\u001b[93;5u"]) {
      const before = selection();
      stdin.push(input);
      await settle(100);
      record("workspace does not reinterpret mixed text, reports or modified keys as jumps", selection() === before, {
        input,
        selected: selection(),
      });
    }

    actions.openQuickOpen();
    await settle(150);
    const beforeSearch = selection();
    stdin.push("]]");
    await settle(100);
    record(
      "workspace quick-open owns bracket text instead of navigating",
      useWorkspacePanel.getReadonlyState().quickOpen?.query === "]]" && selection() === beforeSearch,
      { query: useWorkspacePanel.getReadonlyState().quickOpen?.query, selected: selection() }
    );
  } finally {
    instance.unmount();
    actions.close();
  }
}
