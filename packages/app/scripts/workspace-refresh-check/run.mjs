/**
 * The workspace panel's two refresh-related behaviours that a git poll must not break.
 *
 * The panel learns about the agent's writes from ONE place — `useWorkspaceGit`'s 10s poll — while
 * the tree's rows and the pane's contents come from several module caches that only the manual `r`
 * refresh clears. Two defects came out of that split, and both are pinned here because both were
 * silent (the panel kept rendering, it just rendered the wrong thing):
 *
 *   1. A file created inside an already-listed directory had no ROW. The status only decorates rows
 *      that exist, so `docs/ [2M]` raised its count while the new file was absent from the tree —
 *      and `[` / `]` still selected it, so the jump changed the preview while the cursor had nowhere
 *      to land and nothing scrolled. It read as the key being dead until `r` re-listed everything.
 *
 *   2. Every poll replaced the git status with a NEW `Map`, which rebuilt the row list, which re-ran
 *      the reveal effect, whose `select` action rewrote the cursor — so a tick pulled the cursor
 *      back to the selected file and discarded wherever ↑/↓ had put it.
 *
 * The evidence is read from the component's own state, not from a screenshot: the cursor's row is
 * read back by pressing `Enter`, which selects `items[cursorIndex]`. That is why most of this is
 * headless — unlike `validate:render-smoke`, which needs the renderer's erase/repaint path. Two
 * sections DO read the painted frame (2b, 8), because their subject is a ROW and "is this panel still
 * loading": neither is part of the store's contract, and the same `FakeStdout` that makes the mount
 * possible captures the rows without a TTY.
 *
 * Section 6 is not a refresh behaviour but needs the same fixture: it is the one horizontal binding
 * that must NOT go through the panel's swipe guard (panning a zoomed image), asserted by pressing
 * ← and reading the store's `imagePanX`.
 *
 * Driven by `validate-workspace-refresh-check.mjs`, which bundles this file's imports into one graph
 * and gates the ~40s run behind `WATCH_WORKSPACE_REFRESH=1`.
 */
// MUST stay the first import. The terminal renderer captures `CI` / `CONTINUOUS_INTEGRATION` at
// module load and, when set, writes every frame WITHOUT the erase/repaint sequences — which is what
// sections 2b and 8 reconstruct rows from. GitHub Actions exports `CI=true`, so without this the
// state assertions still pass and every frame read comes back empty (`rows: []`), a failure that
// looks like broken checks rather than an environment mismatch. Shared with the render smoke rather
// than copied: one file, one reason.
import "../render-smoke/neutralize-ci-env.mjs";

import { registerCoreEnv } from "@codent/core";
import { createElement } from "@my-react/react";
import { render } from "@my-react/react-terminal";
import { EventEmitter } from "node:events";
import path from "node:path";
import { Readable } from "node:stream";
import { configureEnv } from "reactivity-store";

import { WorkspaceFileMode } from "./dist/components/WorkspaceFileMode.mjs";
import { CoreEnvProvider } from "./dist/context/core-env-context.mjs";
import { InputScopeProvider } from "./dist/context/input-scope-context.mjs";
import { useSize } from "./dist/hooks/use-size.mjs";
import { useWorkspaceGit } from "./dist/hooks/use-workspace-git.mjs";
import { useWorkspacePanel } from "./dist/hooks/use-workspace-panel.mjs";
import { workspacePanelHint } from "./dist/utils/keyboard-labels.mjs";
import { parseGitStatusZ } from "./dist/utils/workspace-git-paths.mjs";

configureEnv({ allowNonBrowserUpdates: true });

// ── fixture ──────────────────────────────────────────────────────────────────
//
// One nested directory (`docs/`) and two files at the workspace root. The nesting is what symptom 1
// needs — a write INSIDE a directory the panel has already listed — while the root-level files give
// symptom 2 two ADJACENT FILE ROWS, which matters because the cursor is read back with `Enter` and
// `Enter` on a directory row toggles it instead.

const ROOT = "/fixture";

/** rel path → content. Mutated mid-run to simulate the agent's writes. */
const files = new Map([
  ["a.ts", "a\n"],
  ["b.ts", "b\n"],
  ["docs/readme.md", "# hi\n"],
]);

const dirsOf = (dir) => {
  const out = new Set();
  for (const rel of files.keys()) {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) {
      const full = path.posix.join(ROOT, parts.slice(0, i).join("/"));
      if (path.posix.dirname(full) === dir) out.add(path.posix.basename(full));
    }
  }
  return [...out];
};

const entriesOf = (dir) => {
  const out = [];
  for (const name of dirsOf(dir)) out.push({ name, type: "directory" });
  for (const rel of files.keys()) {
    const full = path.posix.join(ROOT, rel);
    if (path.posix.dirname(full) === dir) out.push({ name: path.posix.basename(full), type: "file" });
  }
  return out;
};

/** The git payload as the panel's own parser expects it (`-z`, `XY <path>` records). */
const statusPayload = () =>
  [...files.keys()]
    .map((rel) => ` M ${rel}`)
    .join("\0")
    .concat("\0");

/**
 * How many `git status` reads the panel started.
 *
 * The manual refresh key has no other observable: it clears caches and re-fetches, and "the caches
 * were cleared" is not readable from outside. Counting the read is what tells a bound key from an
 * advertised one.
 */
let gitStatusReads = 0;

/** Opt-in stall for the status read (section 8's in-flight window). */
let statusDelayMs = 0;

const runCommand = async (cmd) => {
  const ok = (stdout) => ({ stdout, stderr: "", exitCode: 0, durationMs: 1 });
  if (cmd.startsWith("git status --porcelain -z")) {
    gitStatusReads++;
    // Section 8 looks at the panel while a read is still in flight; every other section wants it
    // back promptly, so the delay is opt-in.
    if (statusDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, statusDelayMs));
    return ok(statusPayload());
  }
  if (cmd.startsWith("git status --porcelain")) return ok([...files.keys()].map((rel) => ` M ${rel}`).join("\n"));
  if (cmd.startsWith("git status -sb")) return ok("## main\n");
  if (cmd.startsWith("git diff HEAD --numstat -z")) {
    return ok(
      [...files.keys()]
        .map((rel) => `1\t0\t${rel}`)
        .join("\0")
        .concat("\0")
    );
  }
  if (cmd.startsWith("git rev-parse --is-inside-work-tree")) return ok("true\n");
  if (cmd.startsWith("git rev-parse --abbrev-ref")) return ok("main\n");
  if (cmd.startsWith("git rev-parse --short")) return ok("abc1234\n");
  if (cmd.startsWith("git show HEAD:")) {
    return ok(files.get(cmd.slice(cmd.indexOf(":") + 1).replace(/^'|'$/g, "")) ?? "");
  }
  return ok("");
};

/**
 * The workspace env the panel reads from `<CoreEnvProvider>` (`useCoreEnv` throws without it).
 * `registerCoreEnv` also installs it as the ambient env for any core-side code path.
 */
const env = {
  rootPath: ROOT,
  path: path.posix,
  getPlatform: async () => "linux",
  getArch: async () => "arm64",
  getEnv: async () => ({}),
  homedir: async () => "/home",
  // Only the existence of the capability matters to the panel's key routing (`imageViewActive`);
  // section 6 drives the pan step from `setImageGeometry` instead of decoding a real picture.
  imageToText: async (_bytes, options) => ({
    rows: [],
    imageWidth: 800,
    imageHeight: 600,
    region: options.region ?? { x: 0, y: 0, width: 800, height: 600 },
  }),
  runCommand,
  exec: async () => ({ stdout: "", stderr: "", code: 0 }),
  fetch: async () => new Response(""),
  fs: {
    readFile: async (p) => {
      const rel = p.startsWith(`${ROOT}/`) ? p.slice(ROOT.length + 1) : p;
      const content = files.get(rel);
      if (content === undefined) throw new Error(`ENOENT ${p}`);
      return content;
    },
    stat: async () => ({ isDirectory: false, isFile: true, size: 1, mtime: new Date() }),
    readdir: async (p) => entriesOf(p),
    writeFile: async () => {},
    mkdir: async () => {},
    exists: async (p) => p === ROOT || files.has(p.slice(ROOT.length + 1)),
    remove: async () => {},
  },
};
registerCoreEnv(env);

// ── the panel, mounted in a fake terminal ────────────────────────────────────

class FakeStdout extends EventEmitter {
  columns = 120;
  rows = 32;
  isTTY = true;
  chunks = [];
  write(chunk) {
    this.chunks.push(String(chunk));
    return true;
  }
  getColorDepth() {
    return 24;
  }
}

function fakeStdin() {
  const stdin = new Readable({ read() {} });
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};
  return stdin;
}

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Longer than `GIT_REFRESH_INTERVAL_MS` (10s) plus the async fetches a tick runs. */
const PAST_REFRESH_TICK_MS = 12_000;

// The host calls this at bootstrap; without it `screenWidth` is 0 and the panel's layout degenerates.
useSize.getActions().init();
useSize.getReactiveState().state.screenWidth = 120;
useSize.getReactiveState().state.screenHeight = 32;

const stdin = fakeStdin();
// Kept in scope, not passed inline: sections 2b/8 read the painted rows out of it.
const stdout = new FakeStdout();
// `WorkspaceFileMode` answers keys through `useWorkspacePanelInput`, which subscribes only inside a
// `workspace` scope — without the provider the panel renders but ignores every keystroke.
const instance = render(
  createElement(
    CoreEnvProvider,
    { value: env },
    createElement(InputScopeProvider, { value: "workspace" }, createElement(WorkspaceFileMode, null))
  ),
  {
    stdout,
    stdin,
    exitOnCtrlC: false,
    patchConsole: false,
    maxFps: 30,
  }
);

const press = async (seq, wait = 250) => {
  stdin.push(seq);
  await settle(wait);
};

/**
 * The visible rows of the LAST painted frame.
 *
 * Frames are parsed from the last substantial write, the way `render-smoke` does it: a repaint is
 * one erase block followed by the rows it draws, so concatenating instead would count every frame
 * ever painted.
 */
const ESC = String.fromCharCode(27);
const ANSI = new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, "g");
const frameRows = (target = stdout) => {
  const substantial = target.chunks.filter((chunk) => chunk.length > 20);
  const last = substantial.length ? substantial[substantial.length - 1] : "";
  return last
    .replace(ANSI, "")
    .split("\n")
    .map((row) => row.replace(/\s+$/, ""));
};

/** The TREE pane's half of a row — the preview repeats the same file name in its header. */
const inTreeColumn = (row) => row.split("││")[0] ?? "";

const selected = () => useWorkspacePanel.getReadonlyState().selectedPath;
const paneFocus = () => useWorkspacePanel.getReadonlyState().paneFocus;
const mode = () => useWorkspacePanel.getReadonlyState().mode;
const statusEntries = () => parseGitStatusZ(statusPayload()).size;

/**
 * Read back the tree cursor by its row: `←` puts the focus on the tree pane (a no-op there) and
 * `Enter` selects `items[cursorIndex]`.
 *
 * `Enter` is a no-op when the cursor is ALREADY on the selected row, which is the distinction this
 * reports: `onSelectedRow: true` means "the cursor is on the selected row", `moved: true` means "the
 * cursor sits elsewhere — specifically on `after`". Every row these sections touch is a file, so the
 * other `Enter` no-op (a directory row is toggled instead of selected) does not occur.
 */
const readCursor = async () => {
  await press("\u001B[D");
  const before = selected();
  await press("\r");
  const after = selected();
  // Enter moved the focus to the preview pane; put it back so the next ⇅ reaches the tree.
  await press("\u001B[D");
  return { before, after, moved: before !== after, onSelectedRow: before === after };
};

/** Walk with `[` / `]` until `target` is selected. Bounded, so a dead key fails instead of hanging. */
const jumpTo = async (target, direction = "]") => {
  for (let i = 0; i < 12; i++) {
    await press(direction);
    if (selected() === target) return true;
  }
  return false;
};

// ── results ─────────────────────────────────────────────────────────────────

const results = [];
const record = (name, pass, detail) => results.push({ name, pass, detail });

// ── 1. a file created inside an already-listed directory gets a row ─────────

useWorkspacePanel.getActions().open();
await settle(900);

// Visiting `docs/readme.md` expands `docs/` and lists it, which is the state symptom 1 needs: the
// directory's entries are cached, so a plain git poll has no reason to re-read it.
const listedDocs = await jumpTo(path.posix.join(ROOT, "docs/readme.md"));
record("the fixture's nested file is reachable from the start", listedDocs, { selection: selected() });

// The agent's write: a NEW file inside `docs/`, which the panel has already listed.
files.set("docs/new.md", "# new\n");
const newFile = path.posix.join(ROOT, "docs/new.md");

await settle(PAST_REFRESH_TICK_MS);

const jumpLanded = await jumpTo(newFile);
record("`]` reaches the file the agent created (its git status is known)", jumpLanded, {
  selection: selected(),
  statusEntries: statusEntries(),
});

const cursorOnNewRow = jumpLanded ? await readCursor() : null;
record(
  "the cursor lands on the new file's ROW (the interval re-listed the directory)",
  Boolean(cursorOnNewRow?.onSelectedRow),
  { cursor: cursorOnNewRow, expected: newFile }
);

// ── 2. the manual `r` still agrees with the interval ────────────────────────

await press("r", 700);
const jumpAfterR = await jumpTo(newFile);
const cursorAfterR = jumpAfterR ? await readCursor() : null;
record("`r` keeps the same reachable row set", jumpAfterR && Boolean(cursorAfterR?.onSelectedRow), {
  selection: selected(),
  cursor: cursorAfterR,
  mode: mode(),
});

// ── 2b. `r` re-reveals the selection, and the hint names the key it binds ──
//
// `reload()` empties the expand state, so a NESTED selection has no row afterwards — and the reveal
// machinery expands only on a REQUEST (`decideReveal` refuses a bare missing row, which is the rule
// that keeps a user's own collapse shut). So the refresh itself has to raise it. Without that, `r`
// left the tree collapsed under a highlighted row that was no longer the file the preview kept
// showing. The row is the only observable here: rows are not part of the store's contract.
//
// The other half is the hint. `workspacePanelHint` is the only place the refresh chord is
// advertised, and it printed `R` while the panel binds lower case `r` — a key nobody could press.
const rowsInTree = () => frameRows().map(inTreeColumn);

await settle(200);
const revealedBeforeR = selected() === newFile && rowsInTree().some((row) => row.includes("new.md"));

gitStatusReads = 0;
await press("r", 900);
const rowsAfterRefresh = rowsInTree();
record(
  "`r` re-reveals the selected nested file instead of collapsing the tree under it",
  revealedBeforeR && rowsAfterRefresh.some((row) => row.includes("new.md")),
  {
    revealedBeforeR,
    rows: rowsAfterRefresh.filter((row) => row.includes("docs") || row.includes(".md")),
    selected: selected(),
  }
);
const readsFromRefresh = gitStatusReads;

// Negative half — ONE spelling. `R` is what the hint used to print; it must stay inert, or the copy
// and the handler are describing different keys.
gitStatusReads = 0;
await press("R", 500);
const readsFromUpperCase = gitStatusReads;

record("the refresh hint names the key the panel binds (lower case `r`)", workspacePanelHint().includes(" r refresh"), {
  hint: workspacePanelHint(),
});
record("the advertised refresh key really refreshes", readsFromRefresh > 0, { gitStatusReads: readsFromRefresh });
record("upper case `R` is not a second spelling of it", readsFromUpperCase === 0, {
  gitStatusReads: readsFromUpperCase,
});

// ── 3. a tick that rebuilds the rows keeps the cursor where the user put it ──
//
// Two shapes of "the row list was rebuilt": a poll that finds nothing new, and a poll that finds a
// real change. They exercise different fixes. With the worktree unchanged the git status keeps its
// reference (Fix 2), so the rows are not rebuilt at all; the cursor can only be lost when the rows
// DO change, which is what the second half forces. Each half rebuilds its own precondition, because
// reading the cursor back presses `Enter` — which selects the cursor's row and would otherwise leak
// a selection into the next half.

// Diff mode derives its rows straight from the git status, so it is the mode where a poll rebuilds
// the row list. `a.ts` and `b.ts` are adjacent FILE rows there, so one `↓` is a resolvable read.
await press("\t");
await settle(300);

const setupCursorOff = async () => {
  const landed = await jumpTo(path.posix.join(ROOT, "a.ts"));
  await press("\u001B[D"); // focus the tree (a jump leaves it on the preview)
  await press("\u001B[B"); // ↓ off the selected row
  return landed;
};

const selectedA = await setupCursorOff();

// Nothing is edited on purpose: the tick alone must not move the cursor.
await settle(PAST_REFRESH_TICK_MS);

const cursorAfterIdleTick = await readCursor();
record(
  "an idle refresh tick does not pull the cursor back to the selected file",
  selectedA && cursorAfterIdleTick.moved && cursorAfterIdleTick.after !== path.posix.join(ROOT, "a.ts"),
  { cursor: cursorAfterIdleTick, selectedFile: path.posix.join(ROOT, "a.ts"), mode: mode(), focus: paneFocus() }
);

// ── 4. a tick that DOES change the list keeps the cursor too ────────────────
//
// The list-building half: the agent creates a file, so the poll writes a genuinely new status, the
// rows are rebuilt, and the reveal effect runs with a real new row list. Only the cursor-
// realignment gate (Fix 3) can hold the cursor there — which is why the two fixes need separate
// assertions rather than one cursor check that either could satisfy.

const selectedA2 = await setupCursorOff();

files.set("c.ts", "c\n");
await settle(PAST_REFRESH_TICK_MS);

const cursorAfterRealChange = await readCursor();
record(
  "a tick that ADDS a changed file does not pull the cursor back to the selected file either",
  selectedA2 && cursorAfterRealChange.moved && cursorAfterRealChange.after === path.posix.join(ROOT, "b.ts"),
  { cursor: cursorAfterRealChange, selectedFile: path.posix.join(ROOT, "a.ts"), mode: mode() }
);

record("the panel still renders the fixture's rows", statusEntries() > 0, {
  selection: selected(),
  statusEntries: statusEntries(),
});

instance.unmount();

// ── 5. an unchanged poll keeps the git status REFERENCE ─────────────────────
//
// A poll that finds the worktree unchanged must keep the previous `Map`: replacing an equal map
// rebuilds the diff tree's rows, and every row list rebuilt is a new array that re-runs the row-
// identity consumers. This reports the identity directly, so the rule is pinned independently of
// whether the cursor outcome (sections 3-4) also happens to hold.

// The probe records its reading in this module-scoped binding, which this file reads across the 10s
// tick without re-rendering anything. One module graph, so no global object is needed.
let probeReading = null;

const IdentityProbe = () => {
  const { gitStatus, statusVersion } = useWorkspaceGit(ROOT);
  probeReading = { gitStatus, statusVersion };
  return null;
};

const probeStdin = fakeStdin();
const probe = render(createElement(CoreEnvProvider, { value: env }, createElement(IdentityProbe, null)), {
  stdout: new FakeStdout(),
  stdin: probeStdin,
  exitOnCtrlC: false,
  patchConsole: false,
  maxFps: 30,
});

await settle(600);
const firstRead = probeReading;
await settle(PAST_REFRESH_TICK_MS);
const secondRead = probeReading;

probe.unmount();

record(
  "a poll with no edit keeps the SAME git status reference (no row-list churn)",
  firstRead.gitStatus === secondRead.gitStatus && secondRead.statusVersion > firstRead.statusVersion,
  {
    sameReference: firstRead.gitStatus === secondRead.gitStatus,
    versionBefore: firstRead.statusVersion,
    versionAfter: secondRead.statusVersion,
    entries: secondRead.gitStatus.size,
  }
);

// ── 6. a horizontal swipe pans a zoomed image ─────────────────────
//
// ←/→ are the only bytes a trackpad's horizontal swipe produces, so this panel's DISCRETE bindings
// (expand a directory, move focus between the panes, `←` back to the tree) sit behind
// `createWheelGestureGuard`: the first press is held for 25ms and a second one inside that window
// cancels it and swallows the rest of the gesture.
//
// Panning a zoomed image is the one horizontal binding where a press and a swipe are the same
// command — one step, or a stream of steps, which is exactly what panning wants. It used to go
// through the guard anyway, and the result was that a swipe over a zoomed picture panned NOTHING at
// all. These two assertions fail if the pan binding is routed back through the guard.

files.set("shot.png", "\u0089PNG\r\n\u001a\n");

const panStdin = fakeStdin();
const panInstance = render(
  createElement(
    CoreEnvProvider,
    { value: env },
    createElement(InputScopeProvider, { value: "workspace" }, createElement(WorkspaceFileMode, null))
  ),
  {
    stdout: new FakeStdout(),
    stdin: panStdin,
    exitOnCtrlC: false,
    patchConsole: false,
    maxFps: 30,
  }
);
await settle(600);

const panX = () => useWorkspacePanel.getReadonlyState().imagePanX;
const panZoom = () => useWorkspacePanel.getReadonlyState().imageZoom;
const pressPan = async (seq, wait = 120) => {
  panStdin.push(seq);
  await settle(wait);
};

useWorkspacePanel.getActions().open();
useWorkspacePanel.getActions().selectFile(path.posix.join(ROOT, "shot.png"));
useWorkspacePanel.getActions().setPaneFocus("preview");
// The preview normally publishes this; pinning it keeps the step size from depending on when the
// (stubbed) decoder answers. `zoom` is asked for directly so the step stays small: at 8x one press
// moves 1/70 of the pan range, so five of them cannot hit the clamp.
useWorkspacePanel.getActions().setImageGeometry({ imageWidth: 800, imageHeight: 600, maxCols: 60, maxRows: 20 });
// 1 → 1.5 → 2 → 3 → 4 → 6 → 8; the pan window stays centred at 0.5 (`open` just reset it).
for (let i = 0; i < 6; i++) useWorkspacePanel.getActions().zoomImage(1);
await settle(200);

const panStart = panX();
await pressPan("\u001B[D");
const afterSingle = panX();
record("a single ← pans the zoomed image one step", panZoom() > 1 && afterSingle < panStart, {
  zoom: panZoom(),
  from: panStart,
  to: afterSingle,
});

// A swipe: five notches 10ms apart. The pace gate admits one per 32ms, so the count is not five —
// what matters is that the gesture MOVES the window instead of being dropped wholesale.
for (let i = 0; i < 5; i++) await pressPan("\u001B[D", 10);
await settle(200);
const afterSwipe = panX();
record("a burst of ← (a trackpad swipe) pans instead of being swallowed", afterSwipe < afterSingle, {
  from: afterSingle,
  to: afterSwipe,
  singleStep: panStart - afterSingle,
  swipeSteps: (afterSingle - afterSwipe) / Math.max(1e-9, panStart - afterSingle),
});

panInstance.unmount();

// ── 8. the diff pane does not answer before the status read ────────
//
// The status read is an async git call (an HTTP round trip over a remote env), so there is a window
// after the panel opens in which the changed-file tree has no rows because nothing has been READ
// yet. That is not the same fact as "the worktree is clean", and the panel already knows the
// difference elsewhere (`defaultDiffSelection` is only trusted once `statusVersion > 0`). The tree's
// own `loading` flag comes from the FS listing, which lands first, so it cannot stand in for git.
{
  statusDelayMs = 1200;
  const slowStdin = fakeStdin();
  const slowStdout = new FakeStdout();
  const slowInstance = render(
    createElement(
      CoreEnvProvider,
      { value: env },
      createElement(InputScopeProvider, { value: "workspace" }, createElement(WorkspaceFileMode, null))
    ),
    { stdout: slowStdout, stdin: slowStdin, exitOnCtrlC: false, patchConsole: false, maxFps: 30 }
  );
  await settle(300);
  useWorkspacePanel.getActions().open();
  await settle(250);
  slowStdin.push("\t"); // Tab → the changed-file view, while the first read is still in flight
  await settle(250);

  const inFlight = frameRows(slowStdout);
  const inFlightRow = inFlight.find((row) => row.includes("(no changes)") || row.includes("Loading")) ?? "";
  record(
    'the diff pane does not call a worktree with no read yet "(no changes)"',
    inFlightRow.length > 0 && !inFlightRow.includes("(no changes)"),
    { row: inFlightRow, mode: mode() }
  );

  await settle(1400);
  const settledRows = frameRows(slowStdout).map(inTreeColumn);
  record(
    "...and it paints the changed files once the read lands",
    settledRows.some((row) => row.includes("a.ts")),
    {
      rows: settledRows.filter((row) => row.includes(".ts") || row.includes(".md")),
    }
  );

  slowInstance.unmount();
  statusDelayMs = 0;
}

const pass = results.every((result) => result.pass);
console.log(JSON.stringify({ results, pass }, null, 2));
process.exit(pass ? 0 : 1);
