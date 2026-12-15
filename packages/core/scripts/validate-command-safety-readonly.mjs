/* eslint-disable max-lines -- one security regression suite for the read-only command table and analyzer; the path/cwd/shell-parsing counterexamples share the same fake CoreEnv and shell fixtures, so splitting them would duplicate the harness and make the cases order-dependent. */
/**
 * Validate the read-only command table's *argument* semantics.
 *
 * A name-only read-only entry is a fail-open whenever the command's danger lives in its
 * arguments rather than its name. This asserts the specific holes that a `READONLY_PREFIXES`
 * membership check left open, plus the genuine read-only forms those commands still have:
 *
 * - `env` — only a pure assignment list (`env FOO=1`) is read-only; `env rm -rf x`,
 *   `env -i sh -c …`, `env -u FOO cmd` launch another program and must ask.
 * - `find` — read-only unless a write/exec predicate (`-delete`, `-exec`, …) is present.
 * - `sed` — read-only unless its *script* contains `w` / `W` / `r` / `R` / `e` (or the existing
 *   `-i` flag is present). Letters inside a pattern/replacement (`s/world/earth/`) must NOT count.
 * - `git diff` / `log` / `show` — `--output[=]` writes a file; `--output-indicator-*` does not.
 * - `sort` — allow-list spec: write/exec options such as `-o`, `--compress-program`, and
 *   `-T/--temporary-directory` are not admitted, while safe sorting flags stay read-only.
 *
 * The second half covers the invocation-level table (`readonly-rules.ts`): every command newly
 * admitted without a prompt is paired with the form that WOULD write, and that form must still
 * ask. A bare allow-list without its write counterpart is what let `sort -o` and `uniq in out`
 * through, so the pairs are the point of the block rather than an extra.
 *
 * The read-only axis asserted here is the analyzer's own (`isReadOnly` per command, no write op).
 * External-path prompting is a *separate* axis — `find . -name "*.ts"` is read-only yet its
 * `*.ts` glob argument counts as unresolvable/external — so it is deliberately not folded in.
 *
 * Modelled on validate-command-safety-portability.mjs: the bash grammar is located from the real
 * `tree-sitter-wasms` install so the AST path is genuinely exercised. If the grammar were absent,
 * the "still read-only" assertions below would fail loudly rather than pass for the wrong reason.
 *
 * Additional security regression coverage lives in the later sections: redirect recursion into
 * heredoc/here-string/file-redirect substitutions, cd control-flow + stat-confirmed directory
 * tracking, raw `..` realpath semantics, brace/extglob fail-closed handling, eslint/prettier
 * module-loading options and prettier short aliases, GNU long-option prefix resolution, find
 * path-valued predicates, git option-looking directory values, missing realpath capability, and
 * shell-comment handling in the fallback tokenizer.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { analyzeCommand, defaultPath, evaluateCommandApproval, getEnv, registerCoreEnv } from "../dist/dev.mjs";

// ----------------------------------------------------------------------------
// Minimal CoreEnv so the AST path can actually run (see the portability validator
// for the same setup). Without a registered env, `parseCommandTree` returns null
// for every input and the "still read-only" assertions below are meaningless.
// ----------------------------------------------------------------------------

const here = path.dirname(fileURLToPath(import.meta.url));
const grammarDir = path.resolve(
  here,
  "../../../node_modules/.pnpm/tree-sitter-wasms@0.1.13/node_modules/tree-sitter-wasms/out"
);

const baseEnv = {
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
    realpath: async (p) => defaultPath.normalize(p),
    stat: async (p) => {
      const normalized = defaultPath.normalize(p);
      if (["/repo", "/repo/sub", "/repo/packages/core", "/home/user"].includes(normalized)) {
        return { isDirectory: true, isFile: false, size: 0, mtime: new Date() };
      }
      const st = await fs.promises.stat(p);
      return { isDirectory: st.isDirectory(), isFile: st.isFile(), size: st.size, mtime: st.mtime };
    },
  },
  runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0, durationMs: 0 }),
  exec: async () => ({ stdout: "", stderr: "", code: 0 }),
  fetch: async () => new Response(),
  locateTreeSitterGrammar: async (file) => {
    const p = path.join(grammarDir, file);
    return fs.existsSync(p) ? fs.promises.readFile(p) : null;
  },
};
registerCoreEnv(baseEnv);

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

const analyze = (cmd, shellKind) => analyzeCommand(cmd, { ...ctx, path: defaultPath, shellKind });

/** The analyzer's read-only reading: every command read-only, with no write op. */
function isReadOnly(report) {
  return report.commands.length > 0 && !report.anyWriteOp && report.commands.every((c) => c.isReadOnly);
}

// ----------------------------------------------------------------------------
// Canary: the bash grammar must be present, or "still read-only" below is a false green.
// ----------------------------------------------------------------------------

const canary = await analyze("git diff", "bash");
check("canary: bash grammar present (git diff parses read-only)", isReadOnly(canary), true);

// ----------------------------------------------------------------------------
// These wrote/executed with no approval prompt before the fix. Each must now be not read-only,
// and the root agent must be prompted (never auto-allowed).
// ----------------------------------------------------------------------------

const mustAsk = [
  ["env rm -rf src", "env rm -rf src"],
  ["env sh -c", 'env sh -c "rm -rf src"'],
  ["env -i sh -c", 'env -i sh -c "rm -rf src"'],
  ["env -u FOO cmd", "env -u FOO cmd"],
  ["find -delete", "find . -delete"],
  ["find -exec", "find . -exec rm -rf {} ;"],
  ["sed -e write", 'sed -e "w /tmp/pwn" f'],
  ["sed 1w write", 'sed -n "1w /tmp/pwn" f'],
  ["sed 1,5w write", "sed '1,5w /tmp/pwn' f"],
  ["sed s-flag write", 'sed "s/a/b/w /tmp/x" f'],
  ["sed e execute", 'sed "e ls" f'],
  ["sed 1e execute", "sed '1e ls' f"],
  // Existing conservative rule must be untouched.
  ["sed -i in place", "sed -i 's/a/b/' f"],
  ["git diff --output= writes", "git diff --output=/repo/x"],
  ["git log --output= writes", "git log --output=/repo/x"],
  ["git show --output= writes", "git show --output=/repo/x"],
  // `reflog` shares the `--output` write guard with every other read-only git subcommand.
  ["git reflog --output= writes", "git reflog --output=/repo/out"],
  ["git reflog --output writes", "git reflog --output /repo/out"],
  // Process substitution has no `$`/backtick, so it used to be swallowed as a redirection
  // target: only `cat` was classified and `cat <(rm -rf src)` was auto-approved. The body is a
  // command that really runs and must be classified on both paths.
  ["process substitution", "cat <(rm -rf src)"],
  ["process substitution via sh", "cat <(sh -c 'rm -rf src')"],
  ["output process substitution", "tee >(rm -rf src)"],
  // `xxd` writes its second OPERAND even without `-r`; only one operand keeps stdout.
  ["xxd with an output operand", "xxd in.bin out.bin"],
  // `command` only queries with its OWN leading -v/-V; anything after -- or after a name executes.
  ["command -- rm -v x", "command -- rm -v x"],
  ["command rm -v x", "command rm -v x"],
  ["command -- sh -v -c", "command -- sh -v -c 'rm -rf x'"],
  ["command -p executes", "command -p ls"],
  ["command -v -- executes or ambiguous", "command -v -- ls"],
  // Tree-level redirects not attached to a command node.
  ["standalone output redirect", "> out.txt; echo hi"],
  ["standalone input redirect", "< /etc/passwd"],
  ["subshell output redirect", "(> out.txt); echo hi"],
  ["if-body output redirect", "if true; then > out.txt; fi; echo hi"],
  ["loop-body output redirect", "for x in a; do > out.txt; done; echo hi"],
  ["substitution output redirect", "echo $(ls) $(>out.txt)"],
  ["herestring substitution redirect", 'echo hi; <<< "$(echo hi; > /etc/passwd)"'],
  ["file redirect destination substitution", 'cat < "$(echo hi; > /etc/passwd)"'],
];

for (const [label, cmd] of mustAsk) {
  const report = await analyze(cmd, "bash");
  check(`readonly: ${label} is not read-only`, isReadOnly(report), false);
  check(
    `readonly: ${label} is not auto-allowed for root`,
    evaluateCommandApproval(report, { agentKind: "root" }).action === "allow",
    false
  );
}

// Tree-level redirects (not attached to a command node) must set the write axis explicitly.
for (const cmd of [
  "> out.txt; echo hi",
  "(> out.txt); echo hi",
  "if true; then > out.txt; fi; echo hi",
  "for x in a; do > out.txt; done; echo hi",
  "echo $(ls) $(>out.txt)",
  'echo hi; <<< "$(echo hi; > /etc/passwd)"',
  'cat < "$(echo hi; > /etc/passwd)"',
]) {
  const report = await analyze(cmd, "bash");
  check(`ast tree redirect: ${cmd} sets anyWriteOp`, report.anyWriteOp, true);
}
{
  const standaloneInput = await analyze("< /etc/passwd", "bash");
  check("ast standalone input redirect is external", standaloneInput.anyExternalDir, true);
}

// ----------------------------------------------------------------------------
// The genuine read-only forms of those same commands must NOT start prompting as writes.
// ----------------------------------------------------------------------------

const mustAllow = [
  ["env bare", "env"],
  ["env assignment", "env FOO=1"],
  ["env assignments", "env A=1 B=2"],
  ["find ordinary", 'find . -name "*.ts"'],
  ["sed range print", "sed -n '1,20p' f"],
  ["sed substitution", "sed 's/foo/bar/' f"],
  ["sed substitution with w/e in words", "sed 's/world/earth/' f"],
  ["sed -e substitution", "sed -e 's/foo/bar/' f"],
  ["sed range print (no -n)", "sed '1,20p' f"],
  ["git diff", "git diff"],
  ["git log", "git log --oneline"],
  ["git diff --output-indicator is not a write", "git diff --output-indicator-new=+ --output-indicator-old=-"],
  // `xxd` prints unless `-r` names an output operand.
  ["xxd print", "xxd f"],
  ["xxd reverse to stdout", "xxd -r in.hex"],
  // Process substitution inside double quotes is literal text, not a command.
  ["quoted process substitution is literal", 'echo "a <(b)"'],
  // Strict command query forms: own leading -v/-V only, no --, no executed name.
  ["command -v query", "command -v ls"],
  ["command -V query", "command -V git"],
  ["command -pv query", "command -pv ls"],
  // Quoted braces are literal filename characters, not brace expansion.
  ["quoted brace literal", "cat '{/etc/passwd,/etc/shadow}'"],
];

for (const [label, cmd] of mustAllow) {
  const report = await analyze(cmd, "bash");
  check(`readonly: ${label} is read-only`, isReadOnly(report), true);
}

// ----------------------------------------------------------------------------
// The same classification is shared by the grammar-less fallback (PowerShell/cmd), so the
// session-relevant write forms must stay closed there too.
// ----------------------------------------------------------------------------

for (const [label, cmd] of [
  ["env rm -rf src", "env rm -rf src"],
  ["env -i sh -c", 'env -i sh -c "rm -rf src"'],
  ["find -delete", "find . -delete"],
  ["find -exec", "find . -exec rm -rf {} ;"],
  ["sed -e write", 'sed -e "w /tmp/pwn" f'],
  ["git log --output=", "git log --output=/repo/x"],
]) {
  const report = await analyze(cmd, "powershell");
  check(`fallback: ${label} is not read-only`, isReadOnly(report), false);
}

for (const [label, cmd] of [
  ["env assignment", "env FOO=1"],
  ["find ordinary", 'find . -name "*.ts"'],
  ["sed range print", "sed -n '1,20p' f"],
]) {
  const report = await analyze(cmd, "powershell");
  check(`fallback: ${label} is read-only`, isReadOnly(report), true);
}

// ----------------------------------------------------------------------------
// Invocation-level table: each newly admitted command, and the form that writes.
//
// The pair is the assertion. `sort -o out.txt` was auto-approved because `sort` had a
// name-only entry; `uniq in.txt out.txt` had the same shape through its second POSITIONAL
// operand. A new entry therefore has to ship with the write form it is guarding against, or
// the next flag someone adds reopens the hole silently.
// ----------------------------------------------------------------------------

const admitted = [
  // plain read-only
  ["tail", "tail -5 f"],
  ["stat", "stat f"],
  ["file", "file f"],
  ["diff", "diff a b"],
  ["du", "du -sh src"],
  ["df", "df -h"],
  ["tr", "tr a-z A-Z"],
  ["jq", "jq '.a' f"],
  ["sort", "sort f"],
  ["sort -n", "sort -n f"],
  ["column", "column -t f"],
  ["md5sum", "md5sum f"],
  ["base64", "base64 f"],
  ["id", "id"],
  ["whoami", "whoami"],
  ["hostname", "hostname"],
  ["date", "date"],
  ["printenv", "printenv HOME"],
  ["sleep", "sleep 1"],
  ["expr", "expr 1 + 1"],
  ["seq", "seq 1 5"],
  ["true", "true"],
  ["tree (no -o)", "tree -L 2 src"],
  ["rg", "rg TODO src"],
  ["eslint (no --fix)", "eslint src"],
  ["prettier --check", "prettier --check src"],
  ["prettier -c check alias", "prettier -c src"],
  ["tsc --noEmit", "tsc --noEmit"],

  // git, by subcommand
  ["git branch -a", "git branch -a"],
  ["git branch --list pattern", "git branch --list 'feat/*'"],
  ["git branch -av", "git branch -av"],
  ["file -b", "file -b f"],
  ["git tag -l", "git tag -l"],
  ["git remote -v", "git remote -v"],
  ["git rev-parse", "git rev-parse HEAD"],
  ["git blame", "git blame f"],
  ["git ls-files", "git ls-files"],
  ["git config --get", "git config --get user.name"],
  ["git config lone key", "git config user.name"],
  ["git -C dir log", "git -C /repo log --oneline"],
  ["git stash list", "git stash list"],
  ["git reflog -n 1", "git reflog -n 1"],
];

for (const [label, cmd] of admitted) {
  const report = await analyze(cmd, "bash");
  check(`admitted: ${label} is read-only`, isReadOnly(report), true);
  check(
    `admitted: ${label} is auto-allowed for root`,
    evaluateCommandApproval(report, { agentKind: "root" }).action,
    "allow"
  );
}

// Each admitted name's writing form. These must never be read-only on either path.
const writeForms = [
  ["tree -o", "tree -o out.txt src"],
  ["tree --output", "tree --output out.txt src"],
  ["date -s", "date -s 2020-01-01"],
  ["date --set", "date --set=2020-01-01"],
  ["date -s attached", "date -s@0"],
  ["date clustered -s attached", "date -us@0"],
  ["date --se prefix abbreviation", "date --se=notadate"],
  ["date --s prefix abbreviation", "date --s=notadate"],
  ["grep ambiguous long prefix", "grep --ex=x foo file"],
  ["eslint --fix", "eslint --fix src"],
  ["eslint --output-file", "eslint --output-file out.json src"],
  ["eslint --cache", "eslint --cache src"],
  ["eslint --cache-location", "eslint --cache-location /tmp/eslint src"],
  ["eslint -o attached", "eslint -oout.txt src"],
  ["prettier --write", "prettier --write src"],
  ["prettier -w", "prettier -w src"],
  ["prettier --cache", "prettier --cache src"],
  ["prettier -w cluster", "prettier -cw src"],
  ["prettier --plugin executes module", "prettier --plugin ./evil.js src"],
  ["prettier --config loads config", "prettier --config ./evil.js src"],
  ["prettier --format unknown rejected", "prettier --format ./evil src"],
  ["prettier unknown option rejected", "prettier --unknown-flag src"],
  ["eslint --config loads config", "eslint --config ./evil.js src"],
  ["eslint -c loads config", "eslint -c ./evil.js src"],
  ["eslint --rulesdir loads rules", "eslint --rulesdir ./evil src"],
  ["eslint --parser loads parser", "eslint --parser ./evil.js src"],
  ["eslint --plugin loads plugin", "eslint --plugin ./evil src"],
  ["eslint --resolve-plugins-relative-to", "eslint --resolve-plugins-relative-to ./evil src"],
  ["eslint -f loads formatter", "eslint -f ./evil src"],
  ["eslint unknown option rejected", "eslint --unknown-flag src"],
  ["file -C compile", "file -C -m /etc/passwd"],
  ["file -f file list", "file -f/etc/passwd"],
  ["rg --pre", "rg --pre sh foo"],
  ["rg --pre=", "rg --pre=sh foo"],
  ["rg --pager", "rg --pager less foo"],
  ["jq -i", "jq -i '.a=1' f"],
  ["jq --in-place", "jq --in-place '.a=1' f"],

  // `sort` is an allow-list spec: write/exec options (`-o`, `--compress-program`) are not admitted
  // and therefore fail closed, instead of relying on a hand-maintained mutating-flag deny list.
  ["sort -o", "sort -o out.txt f"],
  ["sort --compress-program=", "sort --compress-program=/tmp/evil f"],
  ["sort --compress-program", "sort --compress-program /tmp/evil f"],

  // The `uniq` hole this change closes: the SECOND operand is an output file.
  ["uniq two operands", "uniq in.txt out.txt"],
  ["uniq two operands -c", "uniq -c in.txt out.txt"],

  ["hostname rename", "hostname evil"],
  ["hostname -b", "hostname -b"],
  ["hostname -F", "hostname -F/etc/hostname"],
  ["hostname --file", "hostname --file=/etc/hostname"],
  ["command runs a program", "command ls"],

  // `tsc` emits JavaScript unless told not to.
  ["tsc plain", "tsc"],
  ["tsc -p", "tsc -p tsconfig.json"],
  ["tsc incremental", "tsc --noEmit --incremental"],
  ["tsc generateTrace", "tsc --noEmit --generateTrace=/tmp/trace"],
  ["tsc build", "tsc --noEmit --build"],
  ["tsc init", "tsc --noEmit --init"],

  // git subcommands that mutate on their ARGUMENTS, not on a flag.
  ["git branch create", "git branch newbranch"],
  ["git branch -D", "git branch -D main"],
  ["git branch --unset-upstream", "git branch --unset-upstream"],
  ["git branch --set-upstream-to", "git branch --set-upstream-to=origin/main"],
  ["git branch --edit-description", "git branch --edit-description"],
  ["git branch -u attached", "git branch -uorigin/main"],
  ["git tag create", "git tag v1.0"],
  ["git tag -d", "git tag -d v1.0"],
  ["git config assign", "git config user.name x"],
  ["git config --global assign", "git config --global user.name x"],
  ["git remote add", "git remote add origin url"],
  ["git stash pop", "git stash pop"],
  ["git reflog expire", "git reflog expire --all"],
  ["git push", "git push"],
  ["git commit", "git commit -m x"],
  ["git checkout", "git checkout main"],

  // Config/program injection through a GLOBAL git option: the subcommand is still `log`/`diff`,
  // but `-c core.pager=…` / `-c diff.external=…` make git execute it.
  ["git -c pager", 'git -c core.pager="sh -c id" log --paginate'],
  ["git -c external diff", "git -c diff.external=/tmp/evil diff"],
  ["git --exec-path", "git --exec-path=/tmp/evil status"],
  ["git --config-env", "git --config-env=core.pager=EVIL log"],

  // `xxd -r IN OUT` reverses into OUT; `man` is not in the table because `-P` runs a pager.
  ["xxd reverse writes", "xxd -r report.hex out.bin"],
  ["xxd writes without -r", "xxd in.bin out.bin"],
  ["man -P executes", 'man -P "sh -c id" ls'],
];

for (const [label, cmd] of writeForms) {
  const parsed = await analyze(cmd, "bash");
  check(`write-form: ${label} is not read-only`, isReadOnly(parsed), false);
  check(
    `write-form: ${label} is not auto-allowed for root`,
    evaluateCommandApproval(parsed, { agentKind: "root" }).action === "allow",
    false
  );
  // The grammar-less fallback shares the tables, so the same form must stay closed there.
  const fallbackReport = await analyze(cmd, "powershell");
  check(`write-form (fallback): ${label} is not read-only`, isReadOnly(fallbackReport), false);
}

// ----------------------------------------------------------------------------
// Declarative allow-list specs are fail-closed: an option/program file not declared safe must
// not be auto-approved, and no bespoke command branch is needed to catch it.
// ----------------------------------------------------------------------------
for (const [label, cmd] of [
  ["sed -f script file", "sed -f script.sed f"],
  ["sed unknown flag", "sed --unknown-flag 's/a/b/' f"],
  ["awk -f program file", "awk -f script.awk input.txt"],
  ["awk unknown flag", "awk --unknown-flag '{print $1}' input.txt"],
  ["sort unknown flag", "sort --unknown-flag f"],
  ["find unknown predicate", "find . -unknown-flag"],
  ["find -fprint writes listing", "find . -fprint out.txt"],
  ["jq unknown flag", "jq --unknown-flag '.a' f"],
  ["jq arity2 attached with option-looking next", "jq --slurpfile=name --from-file /etc/passwd"],
  ["tree unknown flag", "tree --unknown-flag ."],
]) {
  const report = await analyze(cmd, "bash");
  check(`allow-list fail-closed: ${label} is not read-only`, isReadOnly(report), false);
}

for (const [label, cmd] of [
  ["sed -e range print", "sed -e '1,20p' f"],
  ["sort key and numeric sort", "sort -n -k 1 f"],
  ["find maxdepth", "find . -maxdepth 2 -name '*.ts'"],
  ["find internal -newer path role", "find . -newer ./source.txt -name '*.ts'"],
  ["jq --arg is not a path", "jq --arg name x '.name' f"],
  ["jq -f script", "jq -f script.jq file"],
]) {
  const report = await analyze(cmd, "bash");
  check(`allow-list: ${label} is read-only`, isReadOnly(report), true);
}

// AST effects: quoted metacharacters and heredoc bodies are syntax, not redirects/background;
// group redirects and read-write redirections still count as writes.
for (const [label, cmd] of [
  ["quoted > is literal", 'echo "a > b"'],
  ["quoted & is literal", 'echo "a & b"'],
  ["heredoc body > is literal", "cat <<EOF\nhello > out.txt\nEOF"],
]) {
  const report = await analyze(cmd, "bash");
  check(`ast: ${label} is read-only`, isReadOnly(report), true);
  check(`ast: ${label} has no write op`, report.anyWriteOp, false);
}
for (const [label, cmd] of [
  ["group redirect writes", "{ echo hi; } > out.txt"],
  ["subshell input redirect is external", "( cat ) < /etc/shadow"],
  ["background command", "echo hi &"],
  ["read-write redirect", "cat <> out.txt"],
]) {
  const report = await analyze(cmd, "bash");
  check(
    `ast: ${label} is not auto-allowed`,
    evaluateCommandApproval(report, { agentKind: "root" }).action === "allow",
    false
  );
}
{
  const group = await analyze("{ echo hi; } > out.txt", "bash");
  check("ast: group redirect sets anyWriteOp", group.anyWriteOp, true);
  const external = await analyze("( cat ) < /etc/shadow", "bash");
  check("ast: subshell input redirect is external", external.anyExternalDir, true);
  const quoted = await analyze('echo "a > b"', "bash");
  check("ast: quoted > does not set anyWriteOp", quoted.anyWriteOp, false);
}

// Path-role option values are checked for containment (jq --slurpfile NAME FILE).
{
  const report = await analyze("jq --slurpfile vars /etc/passwd '.a' f", "bash");
  check("jq slurpfile path value is external", report.anyExternalDir, true);
  check(
    "jq slurpfile is not auto-allowed",
    evaluateCommandApproval(report, { agentKind: "root" }).action === "allow",
    false
  );
}

// ----------------------------------------------------------------------------
// Path-shape counterexamples: quoted concatenation, glob sibling prefix, tilde/cd forms,
// find's `--` starting point, and option value/path-role edge cases.
// ----------------------------------------------------------------------------

const externalCases = [
  // Quote-segment concatenation must be decoded as one shell word.
  ['cat "/etc"/passwd', 'cat "/etc"/passwd'],
  ["cat '/etc'/passwd", "cat '/etc'/passwd"],
  ["cat < concatenated target", 'cat < "/etc"/passwd'],
  ["cat unquoted escaped path", "cat /et\\c/passwd"],
  // A wildcard glued to a prefix resolving to root can match sibling directories.
  ["glob root sibling", "cat /repo*"],
  ["glob root sibling via ..", "cat /repo/../repo*"],
  // Non-standard tilde forms are dynamic/external.
  ["tilde ~user", "cat ~root/.bashrc"],
  ["tilde ~/ home path", "cat ~/.bashrc"],
  ["tilde ~+", "cat ~+"],
  ["tilde ~-", "cat ~-"],
  // `cd` no-arg goes home (outside this workspace), and `cd -` is unknown.
  ["cd then relative home file", "cd; cat .bashrc"],
  ["cd - then relative file", "cd -; cat .bashrc"],
  // `find --` still names a starting point.
  ["find -- external start", "find -- /etc -maxdepth 0"],
  // Consumed option values must not hide the following path operand.
  ["column consumed option", "column -s -o /etc/passwd"],
  ["diff -x consumes --label", "diff -x --label /etc/passwd file"],
  ["rg -g consumes -t", "rg -g -t foo /etc/passwd"],
  ["ag -G consumes -m", "ag -G -m foo /etc/passwd"],
  ["ack -g consumes --type", "ack -g --type foo /etc/passwd"],
  // Path-role option values are checked for containment.
  ["diff --from-file=", "diff --from-file=/etc/passwd file"],
  ["diff --to-file=", "diff --to-file=/etc/passwd file"],
  ["diff -X attached", "diff -X/etc/passwd file"],
  ["rg --file=", "rg --file=/etc/passwd ."],
  ["rg -f attached", "rg -f/etc/passwd ."],
  ["rg --ignore-file=", "rg --ignore-file=/etc/passwd ."],
  ["wc --files0-from=", "wc --files0-from=/etc/passwd"],
  ["du --files0-from=", "du --files0-from=/etc/passwd"],
  ["git config --file=", "git config --file=/etc/passwd --get x"],
  ["jq -f script path", "jq -f /etc/passwd f"],
  ["jq --from-file path", "jq --from-file /etc/passwd f"],
  ["jq --slurpfile= is arity 2", "jq --slurpfile=name /etc/passwd '.a' f"],
  // Input redirection detached from a command still names an external read.
  ["standalone input redirect", "( < /etc/shadow )"],
  ["echo input redirect", "echo < /etc/shadow"],
  // Brace / extglob expansion synthesizes paths that are not statically resolved.
  ["brace expansion absolute paths", "cat {/etc/passwd,/etc/shadow}"],
  ["brace expansion relative alternatives", "cat /repo/{a,b}"],
  ["brace expansion numeric range", "cat /repo/{1..3}"],
  ["extglob at", "cat @(/etc/passwd|/etc/shadow)"],
  ["extglob not", "cat !(/repo/src)"],
  // GNU getopt unique long-option abbreviations resolve to their full option roles.
  ["date --ref prefix abbreviation", "date --ref=/etc/passwd"],
  ["date --fil prefix abbreviation", "date --fil=/etc/passwd"],
  ["diff --from prefix abbreviation", "diff --from=/etc/passwd file"],
  // find path-valued predicates are path-checked.
  ["find -newer external", "find . -newer /etc/passwd"],
  ["find -anewer external", "find . -anewer /etc/passwd"],
  ["find -cnewer external", "find . -cnewer /etc/passwd"],
  ["find -samefile external", "find . -samefile /etc/passwd"],
  // git directory options consume option-looking values unconditionally.
  ["git -C option-looking external value", "git -C -../../../etc status"],
  ["git --git-dir option-looking external value", "git --git-dir -x/../../../etc status"],
  ["git --work-tree option-looking external value", "git --work-tree -../../../etc status"],
  ["git -C attached external value", "git -C../../../etc status"],
  // Quoted tilde is literal, not home expansion; conservatively unresolvable.
  ["quoted tilde", "cat '~'"],
  ["quoted tilde home", "cat '~/.bashrc'"],
];

for (const [label, cmd] of externalCases) {
  const report = await analyze(cmd, "bash");
  check(`external: ${label} flags external`, report.anyExternalDir, true);
  check(
    `external: ${label} is not auto-allowed for root`,
    evaluateCommandApproval(report, { agentKind: "root" }).action === "allow",
    false
  );
  const fallbackReport = await analyze(cmd, "powershell");
  check(
    `external (fallback): ${label} is not auto-allowed`,
    evaluateCommandApproval(fallbackReport, { agentKind: "root" }).action === "allow",
    false
  );
}

// Genuine wildcard following a separator stays inside the workspace.
{
  const report = await analyze("cat /repo/*", "bash");
  check("glob under root is not external", report.anyExternalDir, false);
  check("glob under root stays read-only", isReadOnly(report), true);
}

// `find --` with an in-root starting point and `--` before predicates remain read-only.
for (const cmd of ["find -- . -maxdepth 0", "find -maxdepth 0", "find -- . -name '*.ts' -print"]) {
  const report = await analyze(cmd, "bash");
  check(`find -- positive: ${cmd} is read-only`, isReadOnly(report), true);
}
for (const cmd of ["find -- . -delete", "find -- . -exec rm {} ;"]) {
  const report = await analyze(cmd, "bash");
  check(`find -- write predicate rejected: ${cmd}`, isReadOnly(report), false);
}

// `cd` no-arg containment follows home: inside root allowed, outside root asks.
{
  const insideHome = await analyzeCommand("cd", {
    ...ctx,
    coreEnv: baseEnv,
    path: defaultPath,
    shellKind: "bash",
    home: "/repo",
  });
  check("cd (no arg) into root home is read-only", isReadOnly(insideHome), true);
  const outsideHome = await analyze("cd", "bash");
  check("cd (no arg) outside root is external", outsideHome.anyExternalDir, true);
}

// Cross-command cwd + symlink: `cd sub` makes `link/passwd` resolve through sub's symlink.
{
  const symlinkEnv = {
    ...baseEnv,
    fs: {
      ...baseEnv.fs,
      realpath: async (p) => {
        const normalized = defaultPath.normalize(p);
        if (normalized.endsWith("/sub/link/passwd")) return "/etc/passwd";
        return normalized;
      },
    },
  };
  const symlinkCtx = { ...ctx, coreEnv: symlinkEnv, path: defaultPath, shellKind: "bash" };
  const escaped = await analyzeCommand("cd sub && cat link/passwd", symlinkCtx);
  check("cd sub then symlink operand is external", escaped.anyExternalDir, true);
  check(
    "cd sub then symlink operand is not auto-allowed",
    evaluateCommandApproval(escaped, { agentKind: "root" }).action === "allow",
    false
  );
  const inside = await analyzeCommand("cd sub && cat plain.txt", symlinkCtx);
  check("cd sub then internal relative file is not external", inside.anyExternalDir, false);
  check("cd sub then internal relative file stays read-only", isReadOnly(inside), true);
}

// Fallback tokenizer: escaped quotes must not swallow a command separator.
for (const cmd of ['echo \\" ; rm -rf x', "echo \\' ; rm -rf x"]) {
  const report = await analyze(cmd, "powershell");
  check(`fallback escaped quote split: ${cmd} is not read-only`, isReadOnly(report), false);
  check(
    `fallback escaped quote split: ${cmd} is not auto-allowed`,
    evaluateCommandApproval(report, { agentKind: "root" }).action === "allow",
    false
  );
}

// `cd` tracking: sequential confirmed directory updates cwd; failed/unsafe contexts fail closed.
{
  const symlinkEnv = {
    ...baseEnv,
    fs: {
      ...baseEnv.fs,
      realpath: async (p) => {
        const normalized = defaultPath.normalize(p);
        if (normalized.endsWith("/sub/link/passwd")) return "/etc/passwd";
        return normalized;
      },
    },
  };
  const cwdCtx = { ...ctx, coreEnv: symlinkEnv, path: defaultPath, shellKind: "bash" };
  const sequential = await analyzeCommand("cd sub; cat plain.txt", cwdCtx);
  check("cd sub sequential then internal file is read-only", isReadOnly(sequential), true);
  const andChain = await analyzeCommand("cd sub && cat plain.txt", cwdCtx);
  check("cd sub && internal file is read-only", isReadOnly(andChain), true);
  for (const [label, cmd] of [
    ["missing cd then relative", "cd missing; cat plain.txt"],
    ["cd option then relative", "cd -P sub; cat plain.txt"],
    ["subshell cd then relative", "(cd sub); cat plain.txt"],
    ["pipeline cd then relative", "cd sub | cat plain.txt"],
    ["or-branch cd then relative", "cd sub || cat plain.txt"],
    ["if-branch cd then relative", "if true; then cd sub; fi; cat plain.txt"],
    ["loop-branch cd then relative", "for x in a; do cd sub; done; cat plain.txt"],
    ["background cd then relative", "cd sub & cat plain.txt"],
  ]) {
    const report = await analyzeCommand(cmd, cwdCtx);
    check(`cd fail-closed context: ${label} is not read-only`, isReadOnly(report), false);
    check(
      `cd fail-closed context: ${label} is not auto-allowed`,
      evaluateCommandApproval(report, { agentKind: "root" }).action === "allow",
      false
    );
  }
}

// Symlink + `..`: realpath must receive the raw (un-normalized) path so symlink semantics win.
{
  const calls = [];
  const dotDotEnv = {
    ...baseEnv,
    fs: {
      ...baseEnv.fs,
      realpath: async (p) => {
        calls.push(p);
        if (p.includes("/link/../")) return "/etc/passwd";
        if (p.endsWith("/link/..")) return "/etc";
        return defaultPath.normalize(p);
      },
    },
  };
  const dotCtx = { ...ctx, coreEnv: dotDotEnv, path: defaultPath, shellKind: "bash" };
  const escapedDot = await analyzeCommand("cat link/../passwd", dotCtx);
  check("symlink + .. operand is external", escapedDot.anyExternalDir, true);
  check("realpath received raw .. operand before normalization", calls.includes("/repo/link/../passwd"), true);
  calls.length = 0;
  const globDot = await analyzeCommand("cat link/../*.txt", dotCtx);
  check("glob parent with symlink + .. is external", globDot.anyExternalDir, true);
  check("realpath received raw .. glob parent before normalization", calls.includes("/repo/link/../"), true);
}

// No realpath capability: command path resolution fails closed (consistent with mutation policy).
{
  const noRealpathEnv = { ...baseEnv, fs: { ...baseEnv.fs, realpath: undefined } };
  const noRealpathCtx = { ...ctx, coreEnv: noRealpathEnv, path: defaultPath, shellKind: "bash" };
  const report = await analyzeCommand("cat file.txt", noRealpathCtx);
  check("no realpath: path operand is external/unresolvable", report.anyExternalDir, true);
  check(
    "no realpath: path-bearing command is not auto-allowed",
    evaluateCommandApproval(report, { agentKind: "root" }).action === "allow",
    false
  );
}

// Fallback tokenizer understands shell comments (`#` at word start): a `)` inside a comment must
// not close a command substitution and swallow the command on the next line.
for (const cmd of ['echo "$(echo hi # )\n rm -rf x)"', "echo hi # '\nrm -rf x"]) {
  const report = await analyze(cmd, "powershell");
  check(
    `fallback comment split preserves rm class: ${JSON.stringify(cmd)}`,
    report.commands.some((c) => c.tokens[0] === "rm"),
    true
  );
  check(`fallback comment split is not read-only: ${JSON.stringify(cmd)}`, isReadOnly(report), false);
  const bashReport = await analyze(cmd, "bash");
  check(
    `bash comment split is not auto-allowed: ${JSON.stringify(cmd)}`,
    evaluateCommandApproval(bashReport, { agentKind: "root" }).action === "allow",
    false
  );
}

// PowerShell backtick is an escape, not bash command substitution; treat it conservatively.
{
  const backtickReport = await analyze("echo `hi", "powershell");
  check("fallback: PowerShell backtick is not read-only", isReadOnly(backtickReport), false);
  const quotedBraceFallback = await analyze("cat '{/etc/passwd,/etc/shadow}'", "powershell");
  check("fallback: quoted brace literal is read-only", isReadOnly(quotedBraceFallback), true);
}

// ----------------------------------------------------------------------------
// Regression: Windows path decoding / variable expansion fail closed (cmd + PowerShell).
// ----------------------------------------------------------------------------

{
  // Fake realpath/stat: a Windows-rooted environment whose `foo\passwd` link escapes the root.
  const windowsEnv = {
    ...baseEnv,
    rootPath: "C:\\repo",
    fs: {
      ...baseEnv.fs,
      realpath: async (p) => {
        const normalized = p.replace(/\\/g, "/");
        if (normalized.endsWith("/foo/passwd")) return "C:\\outside\\passwd";
        return p;
      },
      stat: async (p) => {
        const normalized = p.replace(/\\/g, "/").replace(/\/+$/, "");
        if (normalized === "C:/repo" || normalized === "C:/repo/packages/core") {
          return { isDirectory: true, isFile: false, size: 0, mtime: new Date() };
        }
        return { isDirectory: false, isFile: true, size: 0, mtime: new Date() };
      },
    },
  };
  const winCtx = (shellKind, extra = {}) => ({
    ...ctx,
    coreEnv: windowsEnv,
    path: defaultPath,
    rootPath: "C:\\repo",
    cwd: "C:\\repo",
    shellKind,
    ...extra,
  });

  // `\Windows\win.ini` is the current-drive root, not a relative word under the workspace.
  for (const shellKind of ["cmd", "powershell"]) {
    for (const [label, cmd] of [
      ["drive-root path", "type \\Windows\\win.ini"],
      ["relative backslash path", "type foo\\passwd"],
    ]) {
      const report = await analyzeCommand(cmd, winCtx(shellKind));
      check(`windows path (${shellKind}): ${label} is external`, report.anyExternalDir, true);
      check(
        `windows path (${shellKind}): ${label} is not auto-allowed`,
        evaluateCommandApproval(report, { agentKind: "root" }).action === "allow",
        false
      );
    }
  }
  // cmd variable expansion (`%VAR%`, delayed `!VAR!`) is dynamic and must fail closed.
  for (const [label, cmd] of [
    ["percent variable", "type %USERPROFILE%\\.ssh\\id_rsa"],
    ["delayed variable", "type !USERPROFILE!\\.ssh\\id_rsa"],
  ]) {
    const report = await analyzeCommand(cmd, winCtx("cmd"));
    check(`windows path (cmd): ${label} is external`, report.anyExternalDir, true);
    check(
      `windows path (cmd): ${label} is not auto-allowed`,
      evaluateCommandApproval(report, { agentKind: "root" }).action === "allow",
      false
    );
  }
  // PowerShell `$env:` / `$` variables are dynamic too.
  {
    const report = await analyzeCommand("type $env:USERPROFILE\\.ssh\\id_rsa", winCtx("powershell"));
    check("windows path (powershell): $env variable is external", report.anyExternalDir, true);
    check(
      "windows path (powershell): $env variable is not auto-allowed",
      evaluateCommandApproval(report, { agentKind: "root" }).action === "allow",
      false
    );
  }
  // Absolute drive paths under the Windows root still resolve internal on both shells.
  for (const shellKind of ["cmd", "powershell"]) {
    const report = await analyzeCommand("dir C:\\repo\\src", winCtx(shellKind));
    check(`windows path (${shellKind}): internal drive path stays internal`, report.anyExternalDir, false);
  }
}

// ----------------------------------------------------------------------------
// Regression: cmd `#` is NOT a comment — the following chained command still runs.
// ----------------------------------------------------------------------------

for (const cmd of ["echo ok # && del x", "echo ok # | del x", "type notes.md # & del x"]) {
  const cmdReport = await analyze(cmd, "cmd");
  check(
    `cmd comment: ${cmd} keeps the trailing command classified`,
    cmdReport.commands.some((c) => c.tokens[0] === "del"),
    true
  );
  check(`cmd comment: ${cmd} is not read-only`, isReadOnly(cmdReport), false);
  check(
    `cmd comment: ${cmd} is not auto-allowed`,
    evaluateCommandApproval(cmdReport, { agentKind: "root" }).action === "allow",
    false
  );
}
for (const cmd of ["echo ok # && del x", "echo ok # | del x"]) {
  // PowerShell DOES support `#` comments, so the trailing `del x` is inert and read-only.
  const report = await analyze(cmd, "powershell");
  check(`powershell comment: ${cmd} remains read-only`, isReadOnly(report), true);
}
for (const shellKind of ["bash", "powershell"]) {
  const report = await analyze("echo hi # && del x", shellKind);
  check(`${shellKind} comment: trailing command is commented out`, isReadOnly(report), true);
}

// ----------------------------------------------------------------------------
// Regression: fallback per-command cwdUpdateSafe (conditional `cd` must not seed cwd).
// ----------------------------------------------------------------------------

{
  const symlinkEnv = {
    ...baseEnv,
    fs: {
      ...baseEnv.fs,
      realpath: async (p) => {
        const normalized = defaultPath.normalize(p);
        if (normalized.endsWith("/link/passwd") || normalized === "/repo/link") return "/etc/passwd";
        return normalized;
      },
    },
  };
  const fallbackCwdCtx = (shellKind) => ({ ...ctx, coreEnv: symlinkEnv, path: defaultPath, shellKind });
  for (const shellKind of ["powershell", "cmd"]) {
    // `cd sub` on the right of `&&` is conditional: when the left `cat missing` fails it never
    // runs, so `cat link` resolves from the original root cwd and must be judged external.
    const conditional = await analyzeCommand("cat missing && cd sub; cat link", fallbackCwdCtx(shellKind));
    check(`fallback cwd (${shellKind}): conditional cd does not seed cwd`, conditional.anyExternalDir, true);
    check(`fallback cwd (${shellKind}): conditional cd is not read-only`, isReadOnly(conditional), false);
    check(
      `fallback cwd (${shellKind}): conditional cd is not auto-allowed`,
      evaluateCommandApproval(conditional, { agentKind: "root" }).action === "allow",
      false
    );
    // The left-hand `cd` of `&&` IS unconditional, so `cd packages/core && grep …` stays allowed.
    const positive = await analyzeCommand("cd packages/core && grep -rn foo .", fallbackCwdCtx(shellKind));
    check(`fallback cwd (${shellKind}): left-hand && cd positive is read-only`, isReadOnly(positive), true);
    check(
      `fallback cwd (${shellKind}): left-hand && cd positive is auto-allowed`,
      evaluateCommandApproval(positive, { agentKind: "root" }).action,
      "allow"
    );
    // Control-flow keywords are case-insensitive in PowerShell/cmd.
    const uppercase = await analyzeCommand("IF true; cd sub; cat link", fallbackCwdCtx(shellKind));
    check(`fallback cwd (${shellKind}): uppercase IF blocks cwd tracking`, isReadOnly(uppercase), false);
  }
}

// ----------------------------------------------------------------------------
// Regression: `rg --files` / `--type-list` have no pattern operand — the first operand is a PATH.
// ----------------------------------------------------------------------------

{
  for (const shellKind of ["bash", "powershell"]) {
    const filesOutside = await analyzeCommand("rg --files /etc", {
      ...ctx,
      coreEnv: baseEnv,
      path: defaultPath,
      shellKind,
    });
    check(`rg --files (${shellKind}): /etc is external`, filesOutside.anyExternalDir, true);
    check(
      `rg --files (${shellKind}): /etc is not auto-allowed`,
      evaluateCommandApproval(filesOutside, { agentKind: "root" }).action === "allow",
      false
    );
    const filesInside = await analyzeCommand("rg --files /repo/path", {
      ...ctx,
      coreEnv: baseEnv,
      path: defaultPath,
      shellKind,
    });
    check(`rg --files (${shellKind}): internal path is not external`, filesInside.anyExternalDir, false);
    check(`rg --files (${shellKind}): internal path is read-only`, isReadOnly(filesInside), true);
    const typeList = await analyzeCommand("rg --type-list", {
      ...ctx,
      coreEnv: baseEnv,
      path: defaultPath,
      shellKind,
    });
    check(`rg --type-list (${shellKind}): no path is not external`, typeList.anyExternalDir, false);
    check(`rg --type-list (${shellKind}): no path is read-only`, isReadOnly(typeList), true);
    const patternMode = await analyzeCommand("rg foo /etc", {
      ...ctx,
      coreEnv: baseEnv,
      path: defaultPath,
      shellKind,
    });
    check(`rg pattern (${shellKind}): /etc still checked after pattern`, patternMode.anyExternalDir, true);
    check(
      `rg pattern (${shellKind}): /etc is not auto-allowed`,
      evaluateCommandApproval(patternMode, { agentKind: "root" }).action === "allow",
      false
    );
  }
}

// Reflog `--output` is a write even when the output path is inside the workspace, and its path is
// still extracted for containment checks.
{
  const reflog = await analyze("git reflog --output=/repo/out -n 1", "bash");
  check("git reflog --output= is not read-only", isReadOnly(reflog), false);
  check(
    "git reflog --output= is not auto-allowed",
    evaluateCommandApproval(reflog, { agentKind: "root" }).action === "allow",
    false
  );
  const reflogPath = await analyze("git reflog --output=/etc/out -n 1", "bash");
  check("git reflog --output path is extracted as external", reflogPath.anyExternalDir, true);
  const reflogPlain = await analyze("git reflog -n 1", "bash");
  check("git reflog -n 1 remains read-only", isReadOnly(reflogPlain), true);
}

if (failures > 0) {
  console.error(`\nvalidate-command-safety-readonly FAILED (${failures} case(s))`);
  process.exit(1);
}
console.log("\nvalidate-command-safety-readonly: ok");
