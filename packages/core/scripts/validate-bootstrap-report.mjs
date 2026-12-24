/**
 * Validates bootstrap accounting: every attempted extension load lands in exactly one of
 * active/disabled/failed, including fail-open activation errors and loaders that threw before producing
 * an instance. This is the invariant the old per-site counters violated.
 *
 * Run: pnpm --filter @codent/core run validate:bootstrap-report
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  AgentManager,
  BUILTIN_EXTENSION_IDS,
  buildManagedAgent,
  clearCoreEnv,
  createBootstrapReport,
  createCodeModeExtension,
  createCommitAttributionExtension,
  createHooksExtension,
  createJobsExtension,
  createLspExtension,
  recordExtensionError,
  recordExtensionResult,
  registerCoreEnv,
} from "../dist/dev.mjs";

import { TEMP_RM_OPTIONS } from "./helpers/temp-cleanup.mjs";

const report = createBootstrapReport();
assert.deepEqual(report.extensions, {
  attempted: 0,
  active: 0,
  disabled: 0,
  disabledExtensions: [],
  failed: 0,
  failures: [],
});

assert.equal(createLspExtension().id, BUILTIN_EXTENSION_IDS.lsp);
assert.equal(createCodeModeExtension().id, BUILTIN_EXTENSION_IDS.codeMode);
assert.equal(createJobsExtension().id, BUILTIN_EXTENSION_IDS.jobs);
assert.equal(createCommitAttributionExtension().id, BUILTIN_EXTENSION_IDS.commitAttribution);
assert.equal(createHooksExtension().id, BUILTIN_EXTENSION_IDS.hooks);

assert.equal(recordExtensionResult(report, "disk", { id: "active-ext", state: "active" }), true);
assert.deepEqual(report.extensions, {
  attempted: 1,
  active: 1,
  disabled: 0,
  disabledExtensions: [],
  failed: 0,
  failures: [],
});

assert.equal(
  recordExtensionResult(report, "config", {
    id: "failed-ext",
    state: "error",
    error: { message: "activation exploded" },
  }),
  false
);
assert.deepEqual(report.extensions.failures, [{ id: "failed-ext", error: "activation exploded" }]);

assert.equal(
  recordExtensionResult(report, "builtin", { id: "other-error", state: "error" }),
  false,
  "an activation error without a message still counts as a failure"
);
assert.deepEqual(report.extensions.failures.at(-1), { id: "other-error", error: "unknown" });

recordExtensionError(report, "factory", new Error("create failed"));
assert.deepEqual(report.extensions.failures.at(-1), { id: "factory", error: "create failed" });

// A deliberately disabled extension is loaded but not active and NOT a failure. It needs its own
// bucket, or `attempted === active + failed` breaks and the summary reports a phantom failure.
assert.equal(
  recordExtensionResult(report, "config", { id: "off-ext", state: "inactive" }),
  false,
  "a disabled extension is not active"
);
assert.equal(report.extensions.disabled, 1);

assert.equal(
  report.extensions.attempted,
  report.extensions.active + report.extensions.disabled + report.extensions.failed
);
assert.deepEqual(
  {
    attempted: report.extensions.attempted,
    active: report.extensions.active,
    disabled: report.extensions.disabled,
    failed: report.extensions.failed,
  },
  { attempted: 5, active: 1, disabled: 1, failed: 3 },
  "attempted is active + disabled + failed, across all load paths"
);

// ---------------------------------------------------------------------------
// 2. Real bootstrap: a throwing config factory is one attempted + one failed
// ---------------------------------------------------------------------------
{
  const rootPath = await fs.promises.mkdtemp(path.join(os.tmpdir(), "bootstrap-report-"));
  const toAbs = (p) => (path.isAbsolute(p) ? p : path.join(rootPath, p));
  registerCoreEnv({
    rootPath,
    getPlatform: async () => "linux",
    getArch: async () => "x64",
    getEnv: async () => ({}),
    homedir: async () => rootPath,
    fs: {
      readFile: async (p, encoding) => fs.promises.readFile(toAbs(p), encoding ?? "utf-8"),
      writeFile: async (p, content) => fs.promises.writeFile(toAbs(p), content),
      appendFile: async (p, content) => fs.promises.appendFile(toAbs(p), content, "utf8"),
      rename: async (from, to) => fs.promises.rename(toAbs(from), toAbs(to)),
      mkdir: async (p) => fs.promises.mkdir(toAbs(p), { recursive: true }),
      exists: async (p) =>
        fs.promises.access(toAbs(p)).then(
          () => true,
          () => false
        ),
      readdir: async (p) => {
        try {
          const entries = await fs.promises.readdir(toAbs(p), { withFileTypes: true });
          return entries.map((entry) => ({ name: entry.name, type: entry.isDirectory() ? "directory" : "file" }));
        } catch {
          return [];
        }
      },
      stat: async (p) => {
        const st = await fs.promises.stat(toAbs(p));
        return { isDirectory: st.isDirectory(), isFile: st.isFile(), size: st.size, mtime: st.mtime };
      },
      remove: async (p) => fs.promises.rm(toAbs(p), TEMP_RM_OPTIONS),
    },
    runCommand: async () => ({ stdout: "", stderr: "", code: 0 }),
    exec: async () => ({ stdout: "", stderr: "", code: 0 }),
    fetch: async () => new Response(),
  });

  const manager = new AgentManager();
  try {
    const built = await buildManagedAgent({
      config: {
        name: "bootstrap-report",
        model: "test-model",
        modelStyle: "openai",
        skillDirs: [],
        agentDocFilenames: [],
        memory: false,
        mcp: false,
        lsp: false,
        skills: false,
        codeMode: false,
        extensions: [
          {
            create: async () => {
              throw new Error("factory boom");
            },
          },
        ],
      },
      manager,
      getDefaultSkillDirs: async () => [],
    });

    const report = built.bootstrap.report;
    assert.ok(report, "root bootstrap returns a report");
    // The built-ins with no resource gate (Jobs, commit attribution) still load: every other
    // built-in above is switched off deliberately, so this count is the small, stable number.
    // `codent-hooks` stays active with no entries too: it registers `/hooks` as the diagnostics
    // entry point even in a workspace without `.agents/hooks.json`.
    assert.equal(
      report.extensions.attempted,
      5,
      "Jobs + commit attribution + Hooks (active), Image Generation (inactive), config factory (failed)"
    );
    assert.equal(report.extensions.active, 3);
    assert.equal(report.extensions.disabled, 1, "unsupported hosts show Image Generation as inactive");
    assert.equal(report.extensions.disabledExtensions[0].id, BUILTIN_EXTENSION_IDS.imageGeneration);
    assert.match(report.extensions.disabledExtensions[0].reason, /supported local CLI or ACP host/);
    assert.equal(report.extensions.failed, 1);
    assert.equal(report.extensions.failures[0].id, "config");
    assert.match(report.extensions.failures[0].error, /factory boom/);
    assert.equal(
      report.extensions.attempted,
      report.extensions.active + report.extensions.disabled + report.extensions.failed
    );
    assert.deepEqual(report.memory, { enabled: false });

    // The report carries counts plus the disabled ids/reasons — the wiring of a bootstrapped built-in
    // is still asserted through the runner. Without this, dropping its load site left no failing check.
    const infos = built.managed.getExtensionRunner()?.getExtensionInfos() ?? [];
    assert.ok(
      infos.some((info) => info.id === BUILTIN_EXTENSION_IDS.commitAttribution && info.state === "active"),
      "the built-in commit-attribution extension is loaded and active"
    );

    // Bootstrap labels are the same registry constants the extension modules declare.
    const bootstrapSrc = fs.readFileSync(new URL("../src/managers/agent-bootstrap.ts", import.meta.url), "utf8");
    assert.doesNotMatch(bootstrapSrc, /"codent-[a-z-]+"/, "bootstrap uses BUILTIN_EXTENSION_IDS, not literals");
    assert.equal(Object.keys(BUILTIN_EXTENSION_IDS).length, 10, "all built-in extension ids are registered");

    built.managed.getExtensionRunner()?.destroyAll?.();
  } finally {
    clearCoreEnv();
    await fs.promises.rm(rootPath, TEMP_RM_OPTIONS);
  }
}

console.log("bootstrap-report validation passed");
