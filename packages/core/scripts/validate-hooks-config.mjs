/* eslint-disable max-lines -- schema, loader, gates, observers, notes and /hooks rendering share one fake-env/context fixture. */
/**
 * Validation for the configurable hooks extension (`.agents/hooks.json`).
 *
 * The three target use cases — format after an edit, lint before a commit, refuse a dangerous
 * command — are all *cheap to get subtly wrong*: a gate that approves when its own command crashed,
 * a note that never reaches the model because the tool rebuilds its text, a filter that also matches
 * `read_file`. Each assertion below pins one of those, against the real shipped code rather than a
 * re-implementation.
 *
 * Run: pnpm --filter @codent/core run validate:hooks-config
 */

import assert from "node:assert/strict";

import {
  buildHookEnv,
  buildHookPayload,
  createHooksExtension,
  defaultPath,
  describeHookProblems,
  FileError,
  formatHookNote,
  hookApplies,
  hookFailurePolicy,
  hooksFileSchema,
  hooksFor,
  hookTimeoutMs,
  HOOK_GATE_MAX_TIMEOUT_MS,
  HOOK_NOTE_FIELD,
  HOOK_EVENTS,
  OBSERVER_HOOK_POINTS,
  OBSERVER_HOOK_SOURCES,
  isInterceptorHook,
  loadHooksConfig,
  matchesToolPattern,
  resolveHook,
  serializeHookPayload,
  STATIC_INTERCEPTOR_HOOKS,
  TOOL_INTERCEPTOR_FAMILIES,
  workspaceRelativePath,
} from "../dist/dev.mjs";

// ============================================================================
// Fixtures
// ============================================================================

const ROOT = "/workspace";

/** A CoreEnv whose fs is an in-memory map and whose commands are recorded, never spawned. */
function createFakeEnv(files = {}, { homedir = "/home/u", cwd = ROOT } = {}) {
  const written = new Map(Object.entries(files));
  const commands = [];
  return {
    rootPath: ROOT,
    path: defaultPath,
    commands,
    written,
    fs: {
      readFile: async (path) => {
        if (!written.has(path)) throw new FileError("not_found", `ENOENT: ${path}`, path);
        return written.get(path);
      },
      writeFile: async (path, content) => {
        written.set(path, content);
      },
      mkdir: async () => {},
      remove: async (path) => {
        written.delete(path);
      },
      stat: async (path) => ({ size: (written.get(path) ?? "").length }),
      exists: async (path) => written.has(path),
      readdir: async () => [],
    },
    getPlatform: async () => "linux",
    getArch: async () => "arm64",
    getEnv: async () => ({}),
    homedir: async () => homedir,
    cwd: () => cwd,
    runCommand: async (command) => {
      commands.push(command);
      return { stdout: "", stderr: "", exitCode: 0, durationMs: 1 };
    },
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    fetch: async () => new Response(""),
  };
}

/** A fake ExtensionContext that captures what the extension registers. */
function createFakeExtensionContext(env) {
  const interceptors = new Map();
  const decorators = new Map();
  const decoratorOptions = new Map();
  const providers = [];
  const observers = new Map();
  const extensionCommands = new Map();
  const warnings = [];
  const infos = [];
  return {
    coreEnv: env,
    agentId: "agent-1",
    sessionId: "sess-1",
    logger: {
      debug: () => {},
      info: (message) => infos.push(message),
      warn: (message) => warnings.push(message),
      error: () => {},
    },
    interceptors,
    decorators,
    decoratorOptions,
    providers,
    observers,
    extensionCommands,
    warnings,
    infos,
    registerCommand: (cmd) => {
      extensionCommands.set(cmd.name, cmd);
      return () => extensionCommands.delete(cmd.name);
    },
    events: {
      observe: (type, handler) => {
        const list = observers.get(type) ?? [];
        list.push(handler);
        observers.set(type, list);
        return () => {};
      },
      observeAny: () => () => {},
      retained: () => undefined,
    },
    registerInterceptor: (hook, handler) => {
      interceptors.set(hook, handler);
      return () => interceptors.delete(hook);
    },
    registerToolOutputDecorator: (toolName, decorator, options) => {
      decorators.set(toolName, decorator);
      decoratorOptions.set(toolName, options);
      return () => {
        decorators.delete(toolName);
        decoratorOptions.delete(toolName);
      };
    },
    registerContextProvider: (provider) => {
      providers.push(provider);
      return () => {};
    },
  };
}

const pass = (name) => console.log(`  ✓ ${name}`);

// ============================================================================
// 1. Schema + the problems the shape cannot catch
// ============================================================================

{
  const minimal = hooksFileSchema.safeParse({ version: 1, hooks: [{ event: "tool:after", command: "true" }] });
  assert.equal(minimal.success, true, "a minimal entry parses");
  pass("schema accepts a minimal entry");

  // One source of truth: the config's `event` enum is built from the runtime's closed set, so a name
  // the runner would refuse cannot be configurable, and a dispatched point cannot be missing from the
  // file format. Writing the list a second time is the drift this repo's built-in-name rule forbids.
  assert.deepEqual(
    [...HOOK_EVENTS],
    [...TOOL_INTERCEPTOR_FAMILIES, ...STATIC_INTERCEPTOR_HOOKS, ...OBSERVER_HOOK_POINTS],
    "the config event list is the interceptor closed set plus the observer-backed points, in one order"
  );
  // A static point is registrable verbatim; a tool FAMILY is only registrable with a tool suffix
  // (`tool:before` alone is refused — that is the grammar, not a gap in the config surface).
  for (const event of STATIC_INTERCEPTOR_HOOKS) {
    assert.equal(isInterceptorHook(event), true, `config event "${event}" must be dispatchable`);
  }
  for (const family of TOOL_INTERCEPTOR_FAMILIES) {
    assert.equal(isInterceptorHook(`${family}:probe_tool`), true, `config family "${family}" must register`);
  }
  pass("config events are derived from the runtime closed set (no second list)");

  // The observer-backed half: every point names its sources, and the compaction point covers all
  // three kinds the controller emits (a missing kind would silently stop firing for that path).
  assert.deepEqual(
    Object.keys(OBSERVER_HOOK_SOURCES).sort(),
    [...OBSERVER_HOOK_POINTS].sort(),
    "every observer-backed point has a source mapping"
  );
  assert.deepEqual(
    [...OBSERVER_HOOK_SOURCES["compact:before"]],
    ["compaction:auto-start", "compaction:manual-start", "compaction:reactive-start"],
    "compact:before covers every compaction kind"
  );
  pass("observer-backed points map to the events that back them");

  for (const [label, payload] of [
    ["unknown event", { version: 1, hooks: [{ event: "tool:afterwrad", command: "true" }] }],
    ["empty command", { version: 1, hooks: [{ event: "tool:after", command: "" }] }],
    ["unknown key", { version: 1, hooks: [{ event: "tool:after", command: "true", match: "x" }] }],
    ["missing version", { hooks: [] }],
    [
      "tool name with a leading wildcard",
      { version: 1, hooks: [{ event: "tool:after", tools: ["*edit"], command: "x" }] },
    ],
  ]) {
    assert.equal(hooksFileSchema.safeParse(payload).success, false, `${label} must be rejected`);
  }
  pass("schema rejects unknown events, empty commands, unknown keys, a missing version and a leading `*`");

  const problems = describeHookProblems({ event: "agent:stop", command: "true", paths: "x", onError: "deny" }, 0);
  assert.equal(problems.length >= 2, true, "tool filters + deny on a non-gate are both reported");
  assert.match(problems.join("\n"), /paths.*only applies/);
  assert.match(problems.join("\n"), /onError: "deny".*only applies to tool:before/);
  pass("filters on a lifecycle point and `deny` off a gate are named problems");

  const asyncGate = describeHookProblems({ event: "tool:before", command: "true", async: true }, 1);
  assert.match(asyncGate.join("\n"), /cannot be `async`/);
  pass("an async gate is refused (its verdict would arrive after the call)");

  // `async` is only honored on tool:after and the observer points; a result note cannot be
  // delivered asynchronously because it rides the phase that produced it.
  assert.match(
    describeHookProblems({ event: "session:bootstrap", command: "true", async: true }, 0).join("\n"),
    /only applies to tool:after/,
    "async off an honored point is a named problem"
  );
  assert.match(
    describeHookProblems({ event: "tool:after", command: "true", async: true }, 0).join("\n"),
    /cannot deliver `inject: "result"`/,
    "async + the default result injection would silently drop the note"
  );
  assert.match(
    describeHookProblems({ event: "session:shutdown", command: "true", inject: "context" }, 0).join("\n"),
    /cannot be delivered after session:shutdown/,
    "shutdown has no next turn to deliver a context note"
  );
  pass("async is limited to points that can honor it, and cannot silently drop a result note");

  const badRegex = describeHookProblems({ event: "tool:before", command: "true", commands: "([a-z" }, 0);
  assert.match(badRegex.join("\n"), /not a valid regular expression/);
  pass("an uncompilable filter regex fails at load time, not at dispatch time");
}

// ============================================================================
// 2. Failure policy + timeout clamps
// ============================================================================

{
  assert.equal(hookFailurePolicy({ event: "tool:before", command: "x" }), "deny", "a gate fails closed");
  assert.equal(hookFailurePolicy({ event: "tool:after", command: "x" }), "warn", "an observation warns");
  assert.equal(hookFailurePolicy({ event: "tool:before", command: "x", onError: "allow" }), "allow");
  pass("a gate defaults to deny; an observation defaults to warn; `allow` is explicit");

  const gate = hookTimeoutMs({ event: "tool:before", command: "x", timeoutMs: 60_000 });
  assert.equal(gate, HOOK_GATE_MAX_TIMEOUT_MS, "a gate is clamped to the gate ceiling");
  const observation = hookTimeoutMs({ event: "tool:after", command: "x", timeoutMs: 60_000 });
  assert.equal(observation, 30_000, "an observation is clamped to its own ceiling");
  pass("timeouts clamp per point, so one entry cannot starve the interceptor chain");
}

// ============================================================================
// 3. Filters
// ============================================================================

{
  assert.equal(matchesToolPattern("edit_*", "edit_file"), true);
  assert.equal(matchesToolPattern("edit_*", "read_file"), false);
  assert.equal(matchesToolPattern("edit_file", "edit_file"), true);
  pass("tool patterns are exact or a trailing prefix");

  const hook = resolveHook(
    { event: "tool:after", tools: ["edit_file", "write_file"], paths: "\\.tsx?$", command: "x" },
    "t",
    0
  );
  const match = (toolName, args) => hookApplies(hook, { toolName, args, rootPath: ROOT, path: defaultPath });

  assert.equal(match("edit_file", { path: "src/a.ts" }), true);
  assert.equal(match("read_file", { path: "src/a.ts" }), false, "a tool filter is not bypassed by a matching path");
  assert.equal(match("edit_file", { path: "src/a.md" }), false);
  assert.equal(
    match("edit_file", { path: "/workspace/src/a.ts" }),
    true,
    "an absolute in-root path is matched relatively"
  );
  assert.equal(match("edit_file", {}), false, "a missing path does not match a path filter");
  pass("`tools` and `paths` are AND-ed; `read_file` cannot trip an edit hook");

  const commitHook = resolveHook({ event: "tool:before", commands: "^git commit", command: "x" }, "t", 0);
  assert.equal(
    hookApplies(commitHook, {
      toolName: "run_command",
      args: { command: "git commit -m x" },
      rootPath: ROOT,
      path: defaultPath,
    }),
    true
  );
  assert.equal(
    hookApplies(commitHook, {
      toolName: "run_command",
      args: { command: "git status" },
      rootPath: ROOT,
      path: defaultPath,
    }),
    false
  );
  assert.equal(
    hookApplies(commitHook, { toolName: "run_command", args: "not-json", rootPath: ROOT, path: defaultPath }),
    false,
    "a truncated payload has no command to match"
  );
  pass("`commands` matches the run_command argument, so `git commit` can be gated");

  assert.equal(
    workspaceRelativePath(defaultPath, ROOT, "/elsewhere/a.ts"),
    "/elsewhere/a.ts",
    "an out-of-root path keeps its posix form"
  );
  assert.equal(workspaceRelativePath(defaultPath, "/", "/"), ".", "the root itself is '.'");
  assert.equal(workspaceRelativePath(defaultPath, "C:\\Repo", "c:/repo"), ".", "equal roots fold Windows case");
  pass("workspace-relative paths are portable and never silently dropped");
}

// ============================================================================
// 4. Payload + note formatting
// ============================================================================

{
  const context = {
    event: "tool:after",
    cwd: ROOT,
    sessionId: "s",
    toolName: "edit_file",
    args: { path: "src/a.ts" },
    result: { ok: true },
  };
  const payload = buildHookPayload(context);
  assert.deepEqual(payload.tool.args, { path: "src/a.ts" });
  assert.equal(payload.event, "tool:after");
  pass("payload nests the tool name/args/result under `tool`");

  const env = buildHookEnv(context, "/tmp/p.json");
  assert.equal(env.CODENT_FILE, "src/a.ts", "a formatter interpolates $CODENT_FILE");
  assert.equal(env.CODENT_TOOL_NAME, "edit_file");
  assert.equal(env.CODENT_HOOK_PAYLOAD_FILE, "/tmp/p.json");
  pass("the environment carries CODENT_FILE / CODENT_TOOL_NAME / the payload file");

  const huge = serializeHookPayload({ event: "tool:after", cwd: ROOT, tool: { args: { blob: "x".repeat(200_000) } } });
  assert.equal(huge.length <= 33_000, true, "the env payload is clamped");
  pass("the env-var payload is clamped (an oversized variable is an OS error, not a truncation)");

  const note = formatHookNote([
    {
      hook: { entry: { event: "tool:after", command: "prettier" } },
      exitCode: 2,
      stdout: "",
      stderr: "bad syntax",
      timedOut: false,
    },
    {
      hook: { entry: { event: "tool:after", command: "silent" } },
      exitCode: 0,
      stdout: "",
      stderr: "",
      timedOut: false,
    },
  ]);
  assert.match(note, /bad syntax/);
  assert.equal(note.includes("silent"), false, "a silent success adds no noise");
  pass("notes carry failures only");
}

// ============================================================================
// 5. Loading: layers, tolerance, problem reporting
// ============================================================================

{
  const env = createFakeEnv({});
  const empty = await loadHooksConfig(env, { rootPath: ROOT, homedir: "/home/u" });
  assert.deepEqual(empty.hooks, []);
  assert.deepEqual(empty.problems, [], "a missing file is normal, not a problem");
  pass("a workspace with no hooks.json loads silently");

  // The Node fs lets the raw `ENOENT` through instead of mapping it to `FileError("not_found")`.
  // A missing file must be silent in BOTH spellings — this is the shape a real Node host throws,
  // and reporting it made every default workspace log a warning and mark the extension inactive.
  const rawEnoent = {
    ...env,
    fs: {
      ...env.fs,
      readFile: async () => {
        const error = new Error("ENOENT: no such file or directory");
        error.code = "ENOENT";
        throw error;
      },
    },
  };
  const rawMissing = await loadHooksConfig(rawEnoent, { rootPath: ROOT, homedir: "/home/u" });
  assert.deepEqual(rawMissing.problems, [], "a raw ENOENT is a missing file, not a problem");
  pass("a host that throws raw ENOENT (the Node fs) still treats a missing file as normal");

  // One malformed entry (schema-level) must not discard the rest of the file — the module's own
  // invariant. A typo'd event or an empty command is per-entry, like a bad regex.
  const mixed = createFakeEnv({
    "/workspace/.agents/hooks.json": JSON.stringify({
      version: 1,
      hooks: [
        { event: "tool:after", command: "good" },
        { event: "tool:aft", command: "typo-event" },
        { event: "tool:after", command: "" },
      ],
    }),
  });
  const mixedConfig = await loadHooksConfig(mixed, { rootPath: ROOT });
  assert.deepEqual(
    mixedConfig.hooks.map((hook) => hook.entry.command),
    ["good"],
    "a schema-invalid sibling does not disable the valid entry"
  );
  assert.equal(mixedConfig.problems.length >= 2, true, "each bad entry is reported");
  pass("one malformed entry is dropped and reported; the rest of the file still loads");

  const broken = createFakeEnv({ "/workspace/.agents/hooks.json": "{ not json" });
  const brokenConfig = await loadHooksConfig(broken, { rootPath: ROOT });
  assert.match(brokenConfig.problems.join("\n"), /invalid JSON/);
  pass("malformed JSON is reported instead of throwing");

  const layered = createFakeEnv({
    "/home/u/.codent/hooks.json": JSON.stringify({
      version: 1,
      hooks: [{ event: "tool:after", command: "user-hook" }],
    }),
    "/workspace/.agents/hooks.json": JSON.stringify({
      version: 1,
      hooks: [
        { event: "tool:after", command: "project-hook" },
        { event: "tool:before", commands: "([bad", command: "broken-regex" },
      ],
    }),
  });
  const config = await loadHooksConfig(layered, { rootPath: ROOT, homedir: "/home/u" });
  assert.deepEqual(
    config.hooks.map((hook) => hook.entry.command),
    ["user-hook", "project-hook"],
    "user then project"
  );
  assert.equal(config.problems.length, 1, "the bad entry is dropped, the good ones survive");
  assert.deepEqual(config.sources, [".codent/hooks.json", ".agents/hooks.json"]);
  pass("layers accumulate (user first) and one broken entry does not disable the file");

  assert.equal(hooksFor(config, "tool:after").length, 2);
  assert.equal(hooksFor(config, "tool:before").length, 0);
  pass("entries are indexed by point");
}

// ============================================================================
// 6. The extension end-to-end (fake context, fake shell)
// ============================================================================

/** Activate the extension over a config file and return the captured registrations. */
async function activateWith(hooks, { runCommand } = {}) {
  const env = createFakeEnv({
    "/workspace/.agents/hooks.json": JSON.stringify({ version: 1, hooks }),
  });
  const ctx = createFakeExtensionContext(env);
  const calls = [];
  const extension = createHooksExtension({
    runCommand: async (command, options) => {
      calls.push({ command, options });
      return runCommand ? runCommand(command, options) : { stdout: "", stderr: "", exitCode: 0, durationMs: 1 };
    },
  });
  const activation = await extension.activate(ctx);
  return { ctx, env, calls, activation, extension };
}

{
  const { activation, ctx } = await activateWith([]);
  assert.equal(activation?.inactive, undefined, "no entries stays active so /hooks diagnostics stay reachable");
  assert.equal(ctx.interceptors.size, 0);
  assert.ok(ctx.extensionCommands.has("hooks"), "an empty config still registers the /hooks command");
  pass("an empty config registers nothing but /hooks diagnostics");

  // Format-after-edit: the note must reach the model through the decorator. The interceptor does not
  // mutate its input; it puts the note on `modifiedResult`, which the middleware persists into the
  // stored result (the same lifecycle as `_lspDiagnostics`).
  const { ctx: afterCtx, calls } = await activateWith(
    [{ event: "tool:after", tools: ["edit_file"], paths: "\\.ts$", command: "prettier --write $CODENT_FILE" }],
    { runCommand: () => ({ stdout: "formatted", stderr: "", exitCode: 0, durationMs: 3 }) }
  );
  assert.equal(calls.length, 0, "activation runs no command");
  const afterHandler = afterCtx.interceptors.get("tool:after:*");
  assert.ok(afterHandler, "a tool:after hook registers the wildcard family once");
  const event = {
    type: "tool:after:edit_file",
    payload: {
      toolName: "edit_file",
      args: { path: "src/a.ts" },
      result: { path: "src/a.ts" },
      // A prior interceptor (the LSP diagnostics decorator) already replaced the model-facing copy.
      modifiedResult: { path: "src/a.ts", _lspDiagnostics: "line 2: unused" },
      durationMs: 1,
    },
  };
  await afterHandler(event);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.env.CODENT_FILE, "src/a.ts", "the command sees the file it must format");
  assert.equal(calls[0].options.env.CODENT_AGENT_ID, "agent-1", "the hook sees its agent id");
  assert.equal(calls[0].options.env.CODENT_SESSION_ID, "sess-1", "…and the disk session");
  assert.equal(
    event.payload.result[HOOK_NOTE_FIELD],
    undefined,
    "the interceptor does not mutate the input object (the note rides modifiedResult, persisted by the middleware)"
  );
  assert.match(event.payload.modifiedResult[HOOK_NOTE_FIELD], /formatted/, "the model-facing copy carries the note");
  assert.equal(
    event.payload.modifiedResult._lspDiagnostics,
    "line 2: unused",
    "the hook merges into an existing modifiedResult instead of replacing an earlier interceptor's work"
  );

  {
    let receivedSignal,
      abortedByDeactivate = false;
    const hang = (_command, options) =>
      new Promise((resolve) => {
        receivedSignal = options.signal;
        options.signal?.addEventListener("abort", () => {
          abortedByDeactivate = true;
          resolve({ stdout: "", stderr: "aborted", exitCode: -1, durationMs: 1 });
        });
      });
    const slow = await activateWith([{ event: "tool:after", tools: ["edit_file"], command: "slow-fmt" }], {
      runCommand: hang,
    });
    const slowHandler = slow.ctx.interceptors.get("tool:after:*");
    const pendingHook = slowHandler({
      type: "tool:after:edit_file",
      payload: { toolName: "edit_file", args: { path: "src/a.ts" }, result: {}, durationMs: 1 },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(receivedSignal, "the command receives the activation's abort signal");
    assert.equal(receivedSignal.aborted, false, "…not aborted while the extension is live");
    await slow.extension.deactivate();
    assert.equal(abortedByDeactivate, true, "deactivate aborts the running hook command");
    await pendingHook.catch(() => undefined);
  }

  const decorator = afterCtx.decorators.get("edit_file");
  assert.ok(decorator, "the annotated tool gets a decorator, or the note is invisible to the model");
  assert.equal(
    afterCtx.decoratorOptions.get("edit_file")?.followName,
    true,
    "hook notes follow the tool NAME so a re-registered/shadowing implementation still gets the note"
  );
  const rendered = await decorator({ output: event.payload.modifiedResult }, async () => "Edited src/a.ts");
  assert.match(rendered, /Edited src\/a\.ts\n\n<hook/);
  pass("format-after-edit: command runs with $CODENT_FILE, note rides modifiedResult, decorator makes it visible");

  // The same hook must not fire for a tool it does not name, nor for another extension's path.
  await afterHandler({
    type: "tool:after:read_file",
    payload: { toolName: "read_file", args: { path: "src/a.ts" }, result: {}, durationMs: 1 },
  });
  assert.equal(calls.length, 1, "read_file does not run the formatter");
  pass("the tool filter holds at dispatch time");

  // A gate that refuses: exit 2 is a decision.
  const { ctx: gateCtx } = await activateWith(
    [{ event: "tool:before", commands: "^git commit", command: "lint", timeoutMs: 10_000 }],
    {
      runCommand: () => ({ stdout: "", stderr: "lint failed: 3 errors", exitCode: 2, durationMs: 5 }),
    }
  );
  const gateHandler = gateCtx.interceptors.get("tool:before:*");
  const gateEvent = {
    type: "tool:before:run_command",
    payload: { toolName: "run_command", args: { command: "git commit -m x" } },
  };
  await gateHandler(gateEvent);
  assert.equal(gateEvent.skip, true, "exit 2 refuses the call");
  assert.match(gateEvent.reason, /lint failed/, "the hook's own message is the reason the model sees");
  pass("lint-before-commit: exit 2 refuses the call before it runs and explains why");

  // A gate whose command crashed must refuse rather than approve (fail-closed).
  const { ctx: crashCtx } = await activateWith(
    [{ event: "tool:before", commands: "^git commit", command: "missing-binary" }],
    {
      runCommand: () => {
        throw Object.assign(new Error("spawn missing-binary ENOENT"), { code: "spawn_error" });
      },
    }
  );
  const crashEvent = {
    type: "tool:before:run_command",
    payload: { toolName: "run_command", args: { command: "git commit -m x" } },
  };
  await crashCtx.interceptors.get("tool:before:*")(crashEvent);
  assert.equal(crashEvent.skip, true, "a crashed gate denies instead of approving");
  pass("a crashed gate fails closed");

  // …unless the entry explicitly opted out.
  const { ctx: allowCtx } = await activateWith(
    [{ event: "tool:before", commands: "^git commit", command: "flaky", onError: "allow" }],
    {
      runCommand: () => ({ stdout: "", stderr: "boom", exitCode: 1, durationMs: 1 }),
    }
  );
  const allowEvent = {
    type: "tool:before:run_command",
    payload: { toolName: "run_command", args: { command: "git commit -m x" } },
  };
  await allowCtx.interceptors.get("tool:before:*")(allowEvent);
  assert.equal(allowEvent.skip, undefined, "`onError: allow` keeps the call");
  pass("`onError: allow` is the only way a failed gate lets the call through");

  // A gate that succeeds lets the call through and says nothing.
  const { ctx: okCtx } = await activateWith([{ event: "tool:before", commands: "^git commit", command: "lint" }]);
  const okEvent = {
    type: "tool:before:run_command",
    payload: { toolName: "run_command", args: { command: "git commit -m x" } },
  };
  await okCtx.interceptors.get("tool:before:*")(okEvent);
  assert.equal(okEvent.skip, undefined);
  assert.equal(okEvent.reason, undefined);
  pass("a passing gate is silent");

  // Async observation stays off the critical path. `inject: "context"` is required: an async hook
  // cannot deliver a result note (that rides the phase it would finish after), and the loader
  // refuses that combination instead of silently dropping the note.
  const { ctx: asyncCtx, calls: asyncCalls } = await activateWith(
    [{ event: "tool:after", tools: ["edit_file"], command: "slow-check", async: true, inject: "context" }],
    { runCommand: () => ({ stdout: "checked", stderr: "", exitCode: 0, durationMs: 1 }) }
  );
  await asyncCtx.interceptors.get("tool:after:*")({
    type: "tool:after:edit_file",
    payload: { toolName: "edit_file", args: { path: "src/a.ts" }, result: {}, durationMs: 1 },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(asyncCalls.length, 1, "an async hook still runs…");
  assert.match(asyncCtx.providers[0].content(), /checked/, "…and its context note is still delivered");
  pass("`async: true` runs the hook without holding the tool result");

  // Lifecycle points register under their own name.
  // A point the runtime does not dispatch is refused by the schema rather than accepted and silently
  // ignored — the same silent-fail-open the closed interceptor set prevents.
  const { ctx: lifeCtx, activation: lifeActivation } = await activateWith([
    { event: "notification", command: "notify" },
  ]);
  assert.equal(lifeCtx.interceptors.size, 0, "an undispatched point never registers");
  assert.equal(lifeActivation?.inactive, undefined, "the extension stays active so /hooks can report the problem");
  assert.ok(lifeCtx.extensionCommands.has("hooks"), "the diagnostics command remains reachable");
  pass("a point this build does not dispatch is refused at load time, not silently ignored");
}

// ============================================================================
// 7. P2 points: prompt:submit veto, lifecycle observation, context injection
// ============================================================================

{
  // `prompt:submit` is the only config gate that can refuse a user message.
  const { ctx: promptCtx } = await activateWith([{ event: "prompt:submit", command: "check-secrets" }], {
    runCommand: () => ({ stdout: "", stderr: "prompt contains an API key", exitCode: 2, durationMs: 2 }),
  });
  const promptHandler = promptCtx.interceptors.get("prompt:submit");
  assert.ok(promptHandler, "prompt:submit registers under its fixed name");
  const promptEvent = { type: "prompt:submit", payload: { prompt: "here is sk-live-123", agentId: "a1" } };
  await promptHandler(promptEvent);
  assert.equal(promptEvent.skip, true, "exit 2 refuses the message");
  assert.match(promptEvent.reason, /API key/);
  pass("prompt:submit: exit 2 refuses a user message and explains why");

  // …and it FAILS OPEN, unlike a tool gate: a crashing hook must not eat the user's text.
  const { ctx: crashPromptCtx } = await activateWith([{ event: "prompt:submit", command: "broken" }], {
    runCommand: () => ({ stdout: "", stderr: "boom", exitCode: 1, durationMs: 1 }),
  });
  const crashEvent = { type: "prompt:submit", payload: { prompt: "hello", agentId: "a1" } };
  await crashPromptCtx.interceptors.get("prompt:submit")(crashEvent);
  assert.equal(crashEvent.skip, undefined, "a failing prompt hook admits the message");
  assert.equal(crashPromptCtx.warnings.length, 1, "and says so in the log");
  pass("prompt:submit fails OPEN (the message is unrecoverable, a tool call is not)");

  // There is no fail-closed mode to opt into: `onError: "deny"` is refused off `tool:before`, so a
  // crashing prompt hook can never be configured into swallowing a message.
  const denyProblems = describeHookProblems({ event: "prompt:submit", command: "x", onError: "deny" }, 0);
  assert.match(denyProblems.join("\n"), /only applies to tool:before/);
  pass("prompt:submit cannot be configured to fail closed (nothing to lose but the user's message)");

  // Observer-backed points: the run already emits the moment, so the hook subscribes to it — no
  // controller calls into the hooks surface, and there is no second payload to keep in step.
  const { ctx: contextCtx, calls: stopCalls } = await activateWith(
    [{ event: "agent:stop", command: "notify-done", inject: "context" }],
    {
      runCommand: () => ({ stdout: "tests: 12 passed", stderr: "", exitCode: 0, durationMs: 4 }),
    }
  );
  assert.equal(contextCtx.interceptors.has("agent:stop"), false, "agent:stop is NOT an interceptor point");
  assert.equal(contextCtx.providers.length, 1, "a context-injecting hook registers one provider");
  const stopObservers = contextCtx.observers.get("agent:stop") ?? [];
  assert.equal(stopObservers.length, 1, "the hook subscribes to the existing agent:stop event");
  assert.equal(contextCtx.providers[0].content(), "", "nothing is injected before the event fires");

  stopObservers[0]({
    type: "agent:stop",
    agentId: "a1",
    sessionId: "s1",
    payload: { outcome: "aborted", cause: "user-cancelled" },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const injected = contextCtx.providers[0].content();
  assert.match(injected, /<hooks>/);
  assert.match(injected, /12 passed/);
  // Delivered EXACTLY ONCE (drained on read). Keeping the text to make the read idempotent made the
  // same old note re-inject after every compaction that cut its block out of the wire — a hook's
  // output is a moment, not a standing instruction.
  assert.equal(contextCtx.providers[0].content(), "", "the note is delivered once and then drained");
  const stopPayload = JSON.parse(stopCalls[0].options.env.CODENT_HOOK_PAYLOAD);
  assert.equal(stopPayload.outcome, "aborted", "the settled outcome reaches the hook");
  assert.equal(stopPayload.cause, "user-cancelled", "…and its cause");
  assert.equal(stopPayload.agentId, "a1", "…and the agent identity");
  pass("agent:stop hook is an observer of the emitted event, note delivered once");

  // The root's own stop and a child's stop arrive on the SAME event (child scopes up-flow), so
  // `agent:stop` and `subagent:stop` are filters on the envelope, not two events.
  const { ctx: splitCtx, calls: splitCalls } = await activateWith([
    { event: "agent:stop", command: "root-only" },
    { event: "subagent:stop", command: "child-only" },
  ]);
  const handlers = splitCtx.observers.get("agent:stop") ?? [];
  assert.equal(handlers.length, 1, "both points share the one event subscription");
  handlers[0]({ type: "agent:stop", agentId: "root", payload: { outcome: "finished" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    splitCalls.map((call) => call.command),
    ["root-only"],
    "a root stop runs only agent:stop hooks"
  );
  handlers[0]({ type: "agent:stop", agentId: "child", parentId: "root", payload: { outcome: "finished" } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(
    splitCalls.map((call) => call.command),
    ["root-only", "child-only"],
    "a child stop runs only subagent:stop hooks"
  );
  pass("agent:stop vs subagent:stop is the envelope's parentId, on one event");

  // `compact:before` listens to the three start events the controller already emits.
  const { ctx: compactCtx, calls: compactCalls } = await activateWith([
    { event: "compact:before", command: "snapshot-transcript" },
  ]);
  const sources = [...compactCtx.observers.keys()].sort();
  assert.deepEqual(
    sources,
    ["compaction:auto-start", "compaction:manual-start", "compaction:reactive-start"],
    "the hook subscribes to every compaction kind the controller emits"
  );
  compactCtx.observers.get("compaction:manual-start")[0]({
    type: "compaction:manual-start",
    agentId: "a1",
    payload: { tokensBefore: 1000 },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(compactCalls.length, 1);
  assert.equal(compactCalls[0].options.env.CODENT_HOOK_EVENT, "compact:before", "the hook sees its config point");
  const payloadFile = JSON.parse(compactCalls[0].options.env.CODENT_HOOK_PAYLOAD);
  assert.equal(payloadFile.kind, "manual", "the kind comes from the source event name, not a second field");
  pass("compact:before observes the emitted start events and derives the kind");

  // A child's compaction up-flows onto the root bus with `parentId`. `compact:before` is root-only
  // (extensions load for roots), so it must not fire for the child's claim.
  compactCtx.observers.get("compaction:manual-start")[0]({
    type: "compaction:manual-start",
    agentId: "child-1",
    parentId: "a1",
    payload: { tokensBefore: 1000 },
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(compactCalls.length, 1, "a child's compaction does not trigger the root's hook");

  // No provider when no entry asks for it: an ordinary observe-only hook must not add a section.
  const { ctx: plainCtx } = await activateWith([{ event: "agent:stop", command: "notify-done" }]);
  assert.equal(plainCtx.providers.length, 0, "a log-only hook registers no context section");
  pass("a log-only lifecycle hook adds no turn-context section");

  assert.match(
    describeHookProblems({ event: "agent:stop", command: "x", inject: "result" }, 0).join("\n"),
    /needs a tool result/,
    "inject:result is rejected off tool:after"
  );
  pass("inject:result on a non-tool point is a named problem");
}

// ============================================================================
// 9. Visibility: the load line, `/hooks`, and the queue admission path
// ============================================================================

{
  const { ctx, activation } = await activateWith([
    { event: "tool:before", commands: "^git commit", command: "lint" },
    { event: "tool:after", tools: ["edit_file"], command: "prettier" },
  ]);
  assert.equal(activation?.inactive, undefined, "a config with entries loads");
  const loadLine = ctx.infos.join("\n");
  assert.match(loadLine, /hooks: 2 entries active/, "the load summary says how many entries are live");
  assert.match(loadLine, /tool:before x1/, "…and per point, so a silently ignored file is visible");
  assert.match(loadLine, /from \.agents\/hooks\.json/, "…and from which file");
  pass("loading reports entry count, per-point breakdown and the source file");

  const command = ctx.extensionCommands.get("hooks");
  assert.ok(command, "the extension registers a `hooks` command");
  const before = await command.execute([]);
  assert.match(before, /2 entries/, "the table counts the configured entries");
  assert.match(before, /never ran/, "an entry that never matched is named as such, not hidden");
  pass("`/hooks` lists every configured entry before anything runs");

  // Run the gate once, then read the table again: the counters come from the single `runHook`
  // wrapper, so no point can forget to record.
  const gate = ctx.interceptors.get("tool:before:*");
  const event = {
    type: "tool:before:run_command",
    payload: { toolName: "run_command", args: { command: "git commit -m x" } },
    defaultReturn: undefined,
  };
  await gate(event);
  const afterRun = await command.execute([]);
  assert.match(afterRun, /1 ok/, "a successful run is counted");
  assert.match(afterRun, /prettier/, "…and the entry that never ran is still listed");
  pass("`/hooks` counts runs per entry (configured-but-never-matched stays visible)");
}

{
  // A failing entry must be visible as a failure, with its output, not only as a log line.
  const { ctx } = await activateWith([{ event: "tool:after", tools: ["edit_file"], command: "prettier" }], {
    runCommand: () => ({ stdout: "", stderr: "Parse error: unexpected token", exitCode: 1, durationMs: 7 }),
  });
  const interceptor = ctx.interceptors.get("tool:after:*");
  const event = {
    type: "tool:after:edit_file",
    payload: {
      toolName: "edit_file",
      args: { path: "src/a.ts" },
      result: { content: "x" },
      modifiedResult: { content: "x" },
    },
    defaultReturn: undefined,
  };
  await interceptor(event);
  const table = await ctx.extensionCommands.get("hooks").execute([]);
  assert.match(table, /1 failed/, "a failed run is counted as a failure");
  assert.match(table, /last exit 1/, "the last exit code is shown beside the failure");
  assert.match(table, /Parse error/, "the last failure's output is shown in the table");
  pass("`/hooks` shows the last failure and its output");
}

{
  // The steer / follow-up queues must be admitted BEFORE they are queued: the drain that releases
  // them is synchronous, so a queued message never meets the gate otherwise. Asserted on the source
  // because the controller needs a full channel/engine to exercise.
  const { readFile } = await import("node:fs/promises");
  const controller = await readFile(new URL("../src/agent/run/chat-controller.ts", import.meta.url), "utf8");
  for (const method of ["steer", "followUp"]) {
    const from = controller.indexOf(`async ${method}(`);
    assert.notEqual(from, -1, `${method} must be async (it awaits the admission gate)`);
    const body = controller.slice(from, controller.indexOf("\n  }\n", from));
    assert.match(body, /await this\.admitPrompt\(content\)/, `${method} must admit the message before queuing`);
    assert.match(
      body,
      /dropIfStale\(epoch, "(steer|follow-up)"\)/,
      `${method} must re-check a stale epoch (including a switch that completed during the awaited gate)`
    );
    assert.match(
      body,
      /await this\.sendMessage\(content,\s*\{\s*awaitTurn: false,[\s\S]{0,200}receipt: options\.receipt/,
      `${method} must await the idle direct-send path and forward the per-call receipt`
    );
    assert.doesNotMatch(body, /void this\.sendMessage/, `${method} must not discard the gate verdict`);
  }
  const dispatch = await readFile(new URL("../src/agent-session/local-session-dispatch.ts", import.meta.url), "utf8");
  assert.match(dispatch, /await chat\.steer\(/, "the dispatch awaits the now-async steer");
  assert.match(dispatch, /await chat\.followUp\(/, "the dispatch awaits the now-async followUp");
  assert.match(dispatch, /receipt\.refusal/, "a refusal names the hook's reason, not session switching");
  pass("the steer / follow-up queues are admitted before they are queued");
}

console.log("validate:hooks-config — all assertions passed");
