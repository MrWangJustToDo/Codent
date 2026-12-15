/**
 * Validate command-safety classification, with the fallback's fail-safe invariant as the
 * centrepiece.
 *
 * Two things are asserted here, and the second is the reason this script exists at all:
 *
 * 1. POSIX behaviour is unchanged (task 4.9) — adding Windows entries to the arity/file tables
 *    must not alter how an existing POSIX command normalizes or classifies.
 * 2. The table-driven fallback (used when the host shell has no grammar — PowerShell, cmd.exe)
 *    can only ever make the decision *narrower*, never more permissive (task 4.4).
 *
 * Point 2 matters because the fallback grants read-only status from lookup tables rather than
 * from an AST. That is exactly the kind of path that fails in the permissive direction, so it
 * is asserted directly rather than reviewed: an unrecognised command, a write command, a write
 * redirection, a background command, and a path escaping the project root must all fail to be
 * allowed, in every shell kind.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  analyzeCommand,
  classifyShell,
  defaultPath,
  evaluateCommandApproval,
  isShellParsable,
  getEnv,
  registerCoreEnv,
  tokenizeCommandString,
} from "../dist/dev.mjs";

// ----------------------------------------------------------------------------
// Minimal CoreEnv so the AST path can actually run.
//
// This matters more than it looks: without a registered env, `parseCommandTree` returns null
// for every input, so the "POSIX unchanged" assertions below would silently exercise the
// *fallback* path and pass for the wrong reason. The grammar is located from the real
// `tree-sitter-wasms` install so the bash parse is genuine.
// ----------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url));
const grammarDir = path.resolve(
  here,
  "../../../node_modules/.pnpm/tree-sitter-wasms@0.1.13/node_modules/tree-sitter-wasms/out"
);

registerCoreEnv({
  rootPath: "/repo",
  getPlatform: async () => "linux",
  getArch: async () => "x64",
  getEnv: async () => ({ HOME: "/home/user" }),
  homedir: async () => "/home/user",
  fs: {
    readFile: async (p) => fs.promises.readFile(p, "utf8"),
    writeFile: async (p, content) => fs.promises.writeFile(p, content),
    mkdir: async (p) => fs.promises.mkdir(p, { recursive: true }),
    exists: async (p) =>
      fs.promises.access(p).then(
        () => true,
        () => false
      ),
    readdir: async (p) => {
      try {
        const entries = await fs.promises.readdir(p, { withFileTypes: true });
        return entries.map((e) => ({ name: e.name, type: e.isDirectory() ? "directory" : "file" }));
      } catch {
        return [];
      }
    },
    stat: async (p) => {
      const st = await fs.promises.stat(p);
      return { isDirectory: st.isDirectory(), isFile: st.isFile(), size: st.size, mtime: st.mtime };
    },
    realpath: async (p) => p,
  },
  runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0, durationMs: 0 }),
  exec: async () => ({ stdout: "", stderr: "", code: 0 }),
  fetch: async () => new Response(),
  // Only the bash grammar is needed here; a missing one degrades to `null`, which the
  // assertions below would catch as an empty command list.
  locateTreeSitterGrammar: async (file) => {
    const p = path.join(grammarDir, file);
    return fs.existsSync(p) ? fs.promises.readFile(p) : null;
  },
});

let failures = 0;
function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) {
    console.log(`      expected ${JSON.stringify(expected)}`);
    console.log(`      actual   ${JSON.stringify(actual)}`);
  }
}

const ctx = {
  coreEnv: getEnv(),
  rootPath: "/repo",
  cwd: "/repo",
  home: "/home/user",
  env: { HOME: "/home/user" },
  path: undefined, // filled below from the exported defaultPath
};

// --- shell classification ---------------------------------------------------
check("classify /bin/bash", classifyShell("/bin/bash"), "bash");
check("classify Git Bash on Windows", classifyShell("C:\\Program Files\\Git\\bin\\bash.exe"), "bash");
check("classify pwsh.exe", classifyShell("C:\\pwsh.exe"), "powershell");
check("classify cmd.exe", classifyShell("C:\\Windows\\System32\\cmd.exe"), "cmd");
check("classify absent shell", classifyShell(undefined), "unknown");
check("bash is parsable", isShellParsable("bash"), true);
check("powershell is not parsable", isShellParsable("powershell"), false);
check("cmd is not parsable", isShellParsable("cmd"), false);

// --- tokenizer --------------------------------------------------------------
const t = (s) => tokenizeCommandString(s);
check("split on chain", t("ls && cat a.txt"), [["ls"], ["cat", "a.txt"]]);
check("split on pipe", t("cat a.txt | grep x"), [
  ["cat", "a.txt"],
  ["grep", "x"],
]);
check("separator inside quotes is literal", t('echo "a && b"'), [["echo", "a && b"]]);
check("quotes stripped", t("cat 'a b.txt'"), [["cat", "a b.txt"]]);
check("redirection removed, command name intact", t("echo hello > out.txt"), [["echo", "hello"]]);
check("fd redirection removed", t("echo x 2>&1"), [["echo", "x"]]);
// An escaped quote never opens a quoted region, so the separator still splits commands.
check("escaped double quote split", t('echo \\" ; rm -rf x'), [
  ["echo", '"'],
  ["rm", "-rf", "x"],
]);
check("escaped single quote split", t("echo \\' ; rm -rf x"), [
  ["echo", "'"],
  ["rm", "-rf", "x"],
]);
// Adjacent quoted segments decode as one shell word.
check("concatenated quoted word", t('cat "/etc"/passwd'), [["cat", "/etc/passwd"]]);
check("unquoted backslash escape", t("cat /et\\c/passwd"), [["cat", "/etc/passwd"]]);
// Unquoted `#` comments are skipped to end of line (parens inside are inert).
{
  const commented = t("echo hi # )\nrm -rf x");
  check("comment skips parens to newline", commented, [
    ["echo", "hi"],
    ["rm", "-rf", "x"],
  ]);
  const inSub = t('echo "$(echo hi # )\n rm -rf x)"');
  check(
    "comment inside command substitution preserves later command",
    inSub.some((cmd) => cmd[0] === "rm" && cmd[1] === "-rf"),
    true
  );
}
// cmd.exe has no `#` comments: `#` stays an ordinary token and the chained command is still split.
{
  const cmdTokens = tokenizeCommandString("echo ok # && del x", { shellKind: "cmd" });
  check("cmd keeps # and splits trailing command", cmdTokens, [
    ["echo", "ok", "#"],
    ["del", "x"],
  ]);
  const psTokens = tokenizeCommandString("echo ok # && del x", { shellKind: "powershell" });
  check("powershell treats # as a comment", psTokens, [["echo", "ok"]]);
}
// Windows-shell words keep backslashes (separators), while POSIX words keep escape semantics.
{
  check("cmd preserves backslash path", tokenizeCommandString("type \\Windows\\win.ini", { shellKind: "cmd" }), [
    ["type", "\\Windows\\win.ini"],
  ]);
  check(
    "powershell preserves relative backslash path",
    tokenizeCommandString("cat foo\\passwd", { shellKind: "powershell" }),
    [["cat", "foo\\passwd"]]
  );
  check("bash keeps POSIX backslash escape", tokenizeCommandString("cat /et\\c/passwd", { shellKind: "bash" }), [
    ["cat", "/etc/passwd"],
  ]);
}

// --- POSIX regression (task 4.9) -------------------------------------------
const posix = async (cmd) => analyzeCommand(cmd, { ...ctx, path: defaultPath, shellKind: "bash" });

let r = await posix("git status");
check(
  "posix: git status is read-only",
  r.commands.map((c) => c.isReadOnly),
  [true]
);
check(
  "posix: git status normalizes to 'git status'",
  r.commands.map((c) => c.normalized),
  ["git status"]
);
check("posix: git status allowed for root", evaluateCommandApproval(r, { agentKind: "root" }).action, "allow");

r = await posix("rm -rf src");
check(
  "posix: rm is not read-only",
  r.commands.map((c) => c.isReadOnly),
  [false]
);
check("posix: rm asks for root", evaluateCommandApproval(r, { agentKind: "root" }).action, "ask");

r = await posix("echo hi > out.txt");
check(
  "posix: write redirection is not read-only",
  r.commands.map((c) => c.isReadOnly),
  [false]
);

// An unrecognised command must never be allowed, in any shell.
r = await posix("frobnicate --secret");
check(
  "posix: unknown command is not read-only",
  r.commands.map((c) => c.isReadOnly),
  [false]
);

// --- DIRECTORY OPERANDS CARRIED BY OPTIONS ----------------------------------
// `git -C /etc log` and `grep -f /etc/passwd …` read outside the workspace while the command text
// looks like an ordinary read-only invocation. The analyzer used to drop those values (git was not
// a path command at all; `grep -f FILE` had its FILE discarded as "the pattern"), so both were
// auto-approved. Each pair below is the assertion: the external form must ask/deny, the in-root
// form must stay on the fast path.
for (const [label, cmd, external] of [
  ["git -C <outside>", "git -C /etc log", true],
  ["git -C <inside>", "git -C src log", false],
  ["git --git-dir=<outside>", "git --git-dir=/etc/.git log", true],
  ["git --work-tree <outside>", "git --work-tree /etc status", true],
  ["git plain", "git log --oneline", false],
  ["grep -f <outside>", "grep -f /etc/passwd src/index.ts", true],
  ["grep --file=<outside>", "grep --file=/etc/passwd src/index.ts", true],
  ["grep -e <pattern> <outside>", "grep -e TODO /etc/passwd", true],
  ["grep plain", "grep TODO src/index.ts", false],
  ["grep -rn inside", "grep -rn TODO src", false],

  // Read-only commands that were never path-checked: their names pass the read-only table, but the
  // operands are files, so the path axis has to run for them too.
  ["base64 <outside>", "base64 /etc/shadow", true],
  ["base64 inside", "base64 package.json", false],
  ["tree <outside>", "tree /etc", true],
  ["strings <outside>", "strings /etc/shadow", true],
  ["xxd <outside>", "xxd /etc/passwd", true],
  ["stat <outside>", "stat /etc/passwd", true],
  ["md5sum <outside>", "md5sum /etc/passwd", true],
  ["md5sum inside", "md5sum package.json", false],
  ["diff <outside>", "diff package.json /etc/passwd", true],
  ["jq <outside>", "jq . /etc/passwd", true],

  // Search engines: read-only names whose positional operands are files.
  ["rg <outside>", "rg TODO /etc/passwd", true],
  ["rg inside", "rg TODO src/index.ts", false],
  ["rg -g pattern inside", "rg -g '*.ts' TODO src", false],
  ["ag <outside>", "ag TODO /etc/passwd", true],
  ["ack inside", "ack TODO src", false],

  // Value-taking flags are not operands (`tree -P '*.ts'` used to look like an external glob).
  ["tree -P pattern", "tree -P '*.ts' .", false],
  ["tree -I pattern", "tree -I '*.log' src", false],
  ["diff -x pattern", "diff -x '*.o' a b", false],
  ["awk program", "awk '{print $1}' package.json", false],
  ["awk external operand", "awk '{print $1}' /etc/passwd", true],

  // Input redirection names a file just like an operand (`<` is a read, not a write).
  ["input redirect <outside>", "cat < /etc/passwd", true],
  ["input redirect quoted", 'cat < "/etc/passwd"', true],
  ["input redirect inside", "cat < package.json", false],
  ["input redirect with fd", "cat 0< /etc/passwd", true],
  ["input redirect no space", "cat</etc/passwd", true],
  ["input redirect no space inside", "cat<package.json", false],
  ["operand quoted concatenation", 'cat "/etc"/passwd', true],
  ["input redirect quoted concatenation", 'cat < "/etc"/passwd', true],
  ["operand single-quote concatenation", "cat '/etc'/passwd", true],
  ["compound group redirect", "{ base64; } < /etc/shadow", true],
  ["subshell redirect", "( base64 ) < /etc/shadow", true],
  // …but a here-string / null device names nothing project-external, and a `<` inside a quoted
  // argument is literal text.
  ["here-string is not a file", 'cat <<< "hello"', false],
  ["null device read", "cat < /dev/null", false],
  ["quoted less-than is not a redirect", 'grep "a < /etc/x" package.json', false],
]) {
  const report = await posix(cmd);
  check(`posix: ${label} external`, report.anyExternalDir, external);
  check(
    `posix: ${label} verdict`,
    evaluateCommandApproval(report, { agentKind: external ? "subagent" : "root" }).action,
    external ? "deny" : "allow"
  );
}

// --- OUTPUT REDIRECTION: ONLY THE BENIGN FORMS ARE EXEMPT ------------------
// The exemption regex used to accept a bare `1`/`2` after `>`, so a target starting with a digit
// (`> 2fa`, `2>1file`, `> 2024-...log`) was stripped and the command stayed "read-only" — a
// fail-open that auto-approved a real write. `2>&1` / `>/dev/null` / `>&2` must still be exempt.
for (const [label, cmd, isWrite] of [
  ["write to digit-leading target", "echo hi > 2fa", true],
  ["stderr to digit-leading target", "cat x 2>1file", true],
  ["write to dated log", "ls > 2024-11-04.log", true],
  ["write to plain target", "echo hi > out.txt", true],
  ["descriptor duplication", "cmd 2>&1 | tail", false],
  ["null device", "cmd >/dev/null", false],
  ["stdout descriptor", "cmd 1>&2", false],
  // `&>word` is stdout+stderr to a FILE (bash), not a descriptor copy. The old exemption treated
  // `&>2` as benign, so `cmd &>2` (creates a file named "2") was auto-approved.
  ["combined redirect to digit file", "cmd &>2", true],
  ["combined redirect to named file", "cmd &>out.txt", true],
  ["combined redirect to null", "cmd &>/dev/null", false],
  // A null-device PREFIX is not the null device.
  ["null-device name prefix", "echo x >/dev/null.txt", true],
  // The descriptor-duplication branch must end at the target: `>&1file` writes a file.
  ["fd-dup prefix followed by word", "echo hi >&1file", true],
  ["stderr fd-dup prefix followed by word", "echo hi 2>&1file", true],
  ["fd close is benign", "echo hi 2>&-", false],
  ["combined redirect to null with &>", "echo hi &>/dev/null", false],
]) {
  const report = await posix(cmd);
  check(`posix: ${label} write verdict`, report.anyWriteOp, isWrite);
  if (isWrite) {
    check(`posix: ${label} subagent deny`, evaluateCommandApproval(report, { agentKind: "subagent" }).action, "deny");
  }
  const fallbackReport = await analyzeCommand(cmd, { ...ctx, path: defaultPath, shellKind: "powershell" });
  check(`fallback: ${label} write verdict`, fallbackReport.anyWriteOp, isWrite);
}

// --- FALLBACK FAIL-SAFE INVARIANT (task 4.4) -------------------------------
// Same checks under a shell with no grammar — the fallback path.
const fallback = async (cmd) => analyzeCommand(cmd, { ...ctx, path: defaultPath, shellKind: "powershell" });

// The assertion needs a *path argument*, not just a bare command: `dir` alone has no pathArgs,
// so `fileOps` is empty and an "is this path external?" check would pass vacuously. A path
// argument that resolves inside the root is what makes the read-only claim mean something.
r = await fallback("dir src");
check(
  "fallback: dir <path> is read-only and not external",
  [r.commands.map((c) => c.isReadOnly), r.anyExternalDir, r.commands[0].fileOps.length],
  [[true], false, 1]
);
check("fallback: report flags the missing grammar", r.grammarUnavailable, true);
check("fallback: dir allowed for a SUBAGENT", evaluateCommandApproval(r, { agentKind: "subagent" }).action, "allow");

// A Windows path must be judged by win32 rules even when the host is POSIX. This is the case
// the whole change exists for, and it is testable here because `containsPath` picks the path
// flavour from the strings rather than from the host.
r = await analyzeCommand("dir C:\\repo\\src", {
  ...ctx,
  path: defaultPath,
  shellKind: "powershell",
  rootPath: "C:\\repo",
  cwd: "C:\\repo",
});
check("fallback: Windows path inside the root is not external", r.anyExternalDir, false);

r = await analyzeCommand("dir C:\\Users\\me\\proj", {
  ...ctx,
  path: defaultPath,
  shellKind: "powershell",
  rootPath: "C:\\repo",
  cwd: "C:\\repo",
});
check("fallback: Windows path outside the root IS external", r.anyExternalDir, true);

// Quoted Windows path and an unbalanced quote after it: quoting is stripped consistently, while
// an unterminated quote stays fail-closed.
r = await analyzeCommand('type "C:\\repo\\src"', {
  ...ctx,
  path: defaultPath,
  shellKind: "powershell",
  rootPath: "C:\\repo",
  cwd: "C:\\repo",
});
check("fallback: quoted Windows path inside the root is not external", r.anyExternalDir, false);
r = await analyzeCommand('type C:\\repo\\src"', {
  ...ctx,
  path: defaultPath,
  shellKind: "powershell",
  rootPath: "C:\\repo",
  cwd: "C:\\repo",
});
check(
  "fallback: unbalanced quote after Windows path is not allowed",
  evaluateCommandApproval(r, { agentKind: "root" }).action === "allow",
  false
);

r = await fallback("type notes.md");
check(
  "fallback: type is read-only",
  r.commands.map((c) => c.isReadOnly),
  [true]
);

r = await fallback("where git");
check(
  "fallback: where normalizes to 'where'",
  r.commands.map((c) => c.normalized),
  ["where"]
);

// ---------------------------------------------------------------------------
// cmd.exe and PowerShell resolve commands case-insensitively, and report the real file name.
// `where.exe`, `DIR` and `TYPE` are what the shells actually see, so matching only the lowercase
// extension-free spelling left them unrecognised — denied on the very platform this table exists
// for. Canonicalising the name closes both at once.
// ---------------------------------------------------------------------------

for (const [label, cmd, expected] of [
  ["where.exe normalizes like where", "where.exe node", "where"],
  ["WHERE.EXE normalizes like where", "WHERE.EXE node", "where"],
  ["DIR normalizes like dir", "DIR", "dir"],
  ["Dir normalizes like dir", "Dir", "dir"],
  ["TYPE normalizes like type", "TYPE notes.md", "type"],
]) {
  const report = await fallback(cmd);
  check(
    `fallback: ${label}`,
    report.commands.map((c) => c.normalized),
    [expected]
  );
  check(
    `fallback: ${label} is read-only`,
    report.commands.map((c) => c.isReadOnly),
    [true]
  );
}

// A `.cmd`/`.bat` shim is a different program from its bare name (`npm` is a `.cmd` wrapper), so
// it must NOT be folded into the bare name's read-only status by the canonicalisation. `npm` has
// no arity entry, so its prefix is the name alone.
r = await fallback("npm.cmd --version");
check(
  "fallback: a .cmd shim is not silently equated with the bare name",
  [r.commands.map((c) => c.normalized), r.commands.map((c) => c.isReadOnly)],
  [["npm.cmd"], [false]]
);

// --- the invariant: none of these may be allowed ---
const mustNotAllow = [
  ["unrecognised command", "frobnicate --secret"],
  ["write command (del)", "del important.txt"],
  ["write command (copy)", "copy a.txt b.txt"],
  ["write redirection", "echo hi > out.txt"],
  ["append redirection", "echo hi >> out.txt"],
  ["background command", "ping localhost &"],
  ["path escaping the root", "dir /etc/passwd"],
  ["chained read-only + write", "dir && del important.txt"],
  ["chained read-only + unknown", "dir && frobnicate"],

  // --- command substitution: the fail-open this invariant exists to catch ---------------
  // The tokenizer could not split `$(...)` / backticks, so only the outer `echo` was seen,
  // `echo` is read-only, and the whole string was granted read-only status. The substitution
  // body — a real command that really runs — was never classified. Both the quoted and the
  // bare spellings have to be covered: fixing only the quoted one leaves `echo $(rm -rf x)`
  // open, which is the form a model actually writes.
  ["quoted substitution", 'echo "$(rm -rf /tmp/x)"'],
  ["bare substitution", "echo $(rm -rf /tmp/x)"],
  ["backtick substitution", "echo `rm -rf /tmp/x`"],
  ["read-only wrapper + substitution", 'git status "$(rm -rf /tmp/x)"'],
  ["read-only substitution", 'echo "$(cat /etc/passwd)"'],
  ["nested substitution", 'echo "$(cat $(rm -rf /tmp/x))"'],
  ["substitution in an assignment", "x=$(rm -rf /tmp/x)"],
  // Escaped quotes must not merge the trailing command into the read-only one.
  ["escaped quote before ;", 'echo \\" ; rm -rf /tmp/x'],
  ["escaped single quote before ;", "echo \\' ; rm -rf /tmp/x"],
  // Unterminated quote is fail-closed, never a partial read-only echo.
  ["unterminated quote", 'echo "unterminated ; rm -rf /tmp/x'],
];

for (const [label, cmd] of mustNotAllow) {
  const report = await fallback(cmd);
  const decision = evaluateCommandApproval(report, { agentKind: "subagent" });
  check(`invariant: ${label} is NOT allowed for a subagent`, decision.action === "allow", false);
}

// The invariant must also hold for the root agent (ask, never allow).
for (const [label, cmd] of mustNotAllow) {
  const report = await fallback(cmd);
  const decision = evaluateCommandApproval(report, { agentKind: "root" });
  check(`invariant: ${label} is NOT allowed for root`, decision.action === "allow", false);
}

// A parse failure under a bash shell with no productive parse must stay conservative.
const broken = await analyzeCommand(")))", { ...ctx, path: defaultPath, shellKind: "bash" });
check(
  "bash parse failure is not allowed",
  evaluateCommandApproval(broken, { agentKind: "root" }).action === "allow",
  false
);

if (failures > 0) {
  console.error(`\nvalidate:command-safety-portability FAILED (${failures} case(s))`);
  process.exit(1);
}
console.log("\nvalidate-command-safety-portability: ok");
