/**
 * Validates instantiable agent runtimes (`CodentAgent` + `AgentRuntime`).
 *
 * Stage 2 (additive): each `CodentAgent` owns a distinct runtime — its own env,
 * provider, manager, name, and session list — and the ambient env registry still
 * backs `getEnv()` for code that has no runtime in scope.
 *
 * Run: pnpm --filter @codent/core run validate:agent-runtime-instances
 */

import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import {
  AgentManager,
  AgentRuntime,
  clearCoreEnv,
  CodentAgent,
  createListFileTool,
  getEnv,
  registerCoreEnv,
  resolveModelConfigFromProvider,
} from "../dist/dev.mjs";

import { TEMP_RM_OPTIONS } from "./helpers/temp-cleanup.mjs";

/** Minimal CoreEnv stub: create() only reads `rootPath`; dispose reads `destroy?`. */
const fakeEnv = (root) => ({
  rootPath: root,
  fs: {},
  path: { resolve: (...p) => p.join("/") },
  getPlatform: async () => "linux",
  getArch: async () => "x64",
  getEnv: async () => ({}),
  homedir: async () => "/tmp",
  runCommand: async () => ({}),
  exec: async () => ({}),
  fetch: async () => new Response(""),
});

// ---------------------------------------------------------------------------
// 1. AgentRuntime carries env/provider/name; name defaults to the root basename
// ---------------------------------------------------------------------------
{
  const env = fakeEnv("/workspaces/project-alpha");
  const runtime = new AgentRuntime({ env });
  assert.equal(runtime.rootPath, "/workspaces/project-alpha");
  assert.equal(runtime.name, "project-alpha", "name defaults to the workspace root basename");
  assert.equal(runtime.env.rootPath, "/workspaces/project-alpha", "runtime carries its env (resolved copy)");
  assert.ok(runtime.env.rootPath.length > 0, "the runtime carries the workspace it was built for");

  const named = new AgentRuntime({ env, name: "custom" });
  assert.equal(named.name, "custom", "an explicit name wins");
}

// ---------------------------------------------------------------------------
// 2. Two CodentAgents are isolated runtimes
// ---------------------------------------------------------------------------
{
  const a = await CodentAgent.create({
    env: fakeEnv("/tmp/runtime-a"),
    direct: { model: "m-a", style: "openai", baseURL: "http://a", apiKey: "key-a" },
    name: "Alpha",
  });
  const b = await CodentAgent.create({
    env: fakeEnv("/tmp/runtime-b"),
    direct: { model: "m-b", style: "openai", baseURL: "http://b", apiKey: "key-b" },
  });

  // Identity was only ever a proxy for this: what must not be shared is the state a runtime owns.
  assert.notEqual(a.host, b.host, "each runtime has its own session host");
  assert.notEqual(a.getEnv(), b.getEnv(), "each runtime has its own env");
  assert.notEqual(a.getManager(), b.getManager(), "each runtime has its own manager");
  assert.equal(a.getRootPath(), "/tmp/runtime-a");
  assert.equal(b.getRootPath(), "/tmp/runtime-b");
  assert.equal(a.getName(), "Alpha", "explicit runtime name");
  assert.equal(b.getName(), "runtime-b", "default runtime name from the root basename");

  assert.deepEqual(await a.listSessions(), [], "runtime A owns no sessions");
  assert.deepEqual(await b.listSessions(), [], "runtime B owns no sessions (no shared registry)");

  // Provider isolation: the host exposes the runtime provider, and model resolution
  // through it resolves THAT runtime's connection (not the ambient registry).
  assert.equal(a.host.getModelProvider(), a.getModelProvider(), "the local host exposes its runtime's provider");
  const { connection: connA } = await resolveModelConfigFromProvider({}, a.host.getModelProvider());
  const { connection: connB } = await resolveModelConfigFromProvider({}, b.host.getModelProvider());
  assert.equal(connA.baseURL, "http://a");
  assert.equal(connA.apiKey, "key-a");
  assert.equal(connA.model, "m-a");
  assert.equal(connB.baseURL, "http://b");
  assert.equal(connB.apiKey, "key-b");
  assert.equal(connB.model, "m-b");
  assert.notEqual(connA.apiKey, connB.apiKey, "each runtime resolves its own provider key");

  await a.dispose();
  await b.dispose();
}

// ---------------------------------------------------------------------------
// 2a. An INJECTED manager belongs to the injector: dispose must not destroy it
// ---------------------------------------------------------------------------
//
// `dispose()` used to tear down `options.manager` unconditionally. That manager can hold other
// runtimes' root agents (the documented advanced/test injection), so disposing one runtime
// destroyed sessions it never created. `ownsManager` defaults to false for an injected manager.
{
  const env = fakeEnv("/tmp/injected-manager");
  let envDisposals = 0;
  let providerDisposals = 0;
  env.destroy = async () => {
    envDisposals += 1;
  };
  const provider = {
    destroy: async () => {
      providerDisposals += 1;
    },
  };
  const runtime = new AgentRuntime({ env, modelProvider: provider, ownsEnv: true });
  const manager = new AgentManager(runtime);
  let managerDisposals = 0;
  manager.dispose = async () => {
    managerDisposals += 1;
  };

  const agent = await CodentAgent.create({ env, manager });
  let hostCloseAllCalls = 0;
  agent.host.closeAll = async () => {
    hostCloseAllCalls += 1;
  };
  await agent.dispose();
  assert.equal(managerDisposals, 0, "dispose must not tear down a manager it did not build");
  assert.equal(hostCloseAllCalls, 1, "dispose still closes the local host it created itself");
  assert.equal(providerDisposals, 0, "a borrowed runtime's provider is not destroyed");
  assert.equal(envDisposals, 0, "nor its env (ownsEnv belongs to the injector)");

  const owned = await CodentAgent.create({ env, ownsManager: true, manager });
  await owned.dispose();
  assert.equal(managerDisposals, 1, "an explicit ownsManager: true keeps the old ownership");
  assert.equal(providerDisposals, 0, "ownsManager does not silently claim the runtime");
  assert.equal(envDisposals, 0, "…or its env");
}

// ---------------------------------------------------------------------------
// 2a-bis. An INJECTED provider belongs to the caller, even when the runtime is ours
// ---------------------------------------------------------------------------
//
// `create`'s failure path has always gated on `ownsProvider` ("an injected `provider` is the
// caller's object and must survive this failure"), but `disposeInner` only checked `ownsRuntime`.
// ACP passes one provider object to its boot runtime AND every per-session runtime, so deleting one
// session destroyed the shared provider — harmless only while no provider implements `destroy`.
{
  const env = fakeEnv("/tmp/injected-provider");
  let providerDisposals = 0;
  const provider = {
    destroy: async () => {
      providerDisposals += 1;
    },
  };
  const agent = await CodentAgent.create({ env, provider });
  await agent.dispose();
  assert.equal(providerDisposals, 0, "an injected provider is the caller's object and survives dispose");

  // A host that BUILT the provider and handed it in takes ownership explicitly. Without this the
  // only release point a host had was `ownsRuntime: true`, which (before the identity check) could
  // destroy a runtime it merely borrowed.
  let explicitDisposals = 0;
  const ownedProvider = {
    destroy: async () => {
      explicitDisposals += 1;
    },
  };
  const explicit = await CodentAgent.create({
    env: fakeEnv("/tmp/explicit-provider"),
    provider: ownedProvider,
    ownsProvider: true,
  });
  await explicit.dispose();
  assert.equal(explicitDisposals, 1, "ownsProvider: true releases a caller-built provider");
}

// ---------------------------------------------------------------------------
// 2a-bis-2. `ownsRuntime: true` does not imply the provider is ours
// ---------------------------------------------------------------------------
{
  const env = fakeEnv("/tmp/borrowed-provider");
  let providerDisposals = 0;
  const provider = {
    destroy: async () => {
      providerDisposals += 1;
    },
  };
  const agent = await CodentAgent.create({ env, provider, ownsRuntime: true });
  await agent.dispose();
  assert.equal(
    providerDisposals,
    0,
    "ownsRuntime governs the runtime; a provider passed in stays the caller's (that is `ownsProvider`)"
  );

  // An explicit claim is honoured only for the provider THIS handle attached. With an injected
  // runtime the caller's object was never attached (the runtime carries its own), so `true` must not
  // reach into a provider the injector still owns — ACP shares one across every session runtime.
  const sharedRuntime = new AgentRuntime({
    env: fakeEnv("/tmp/shared-provider-runtime"),
    modelProvider: { destroy: async () => undefined },
  });
  const sharedManager = new AgentManager(sharedRuntime);
  let sharedDisposals = 0;
  sharedRuntime.modelProvider.destroy = async () => {
    sharedDisposals += 1;
  };
  const shared = await CodentAgent.create({
    env: fakeEnv("/tmp/shared-provider-runtime"),
    provider: { destroy: async () => undefined },
    ownsProvider: true,
    manager: sharedManager,
  });
  await shared.dispose();
  assert.equal(
    sharedDisposals,
    0,
    "ownsProvider cannot claim a provider this handle never attached (an injected runtime's own)"
  );
}

// ---------------------------------------------------------------------------
// 2b. Remote-session dispose only destroys sessions this runtime created
// ---------------------------------------------------------------------------
{
  const destroyed = [];
  const host = {
    create: async () => ({ session: { id: "agent-owned" } }),
    connect: (agentId) => ({ id: agentId }),
    list: async () => {
      throw new Error("dispose must not enumerate the remote host catalog");
    },
    destroy: async (agentId) => {
      destroyed.push(agentId);
    },
  };
  const runtime = await CodentAgent.create({ env: fakeEnv("/tmp/remote-owned"), host });
  await runtime.createSession({ name: "owned", model: "m" });
  const connectedOnly = runtime.getSession("agent-connected-only");
  assert.equal(connectedOnly?.id, "agent-connected-only");

  await runtime.dispose();
  assert.deepEqual(destroyed, ["agent-owned"], "dispose destroys only sessions created by this runtime");

  // A disposed handle must not mint new work: the teardown loop already enumerated its snapshot,
  // so a session created afterwards would never be destroyed by anything.
  assert.equal(runtime.getSession("agent-owned"), undefined, "a disposed handle exposes no session");
  assert.deepEqual(await runtime.listSessions(), [], "a disposed handle lists nothing");
  let rejected = false;
  try {
    await runtime.createSession({ name: "too-late", model: "m" });
  } catch {
    rejected = true;
  }
  assert.equal(rejected, true, "createSession after dispose is refused");
  await runtime.destroySession("agent-owned");
}

// ---------------------------------------------------------------------------
// 3. Ambient fallback keeps the legacy bootstrap working
// ---------------------------------------------------------------------------
{
  registerCoreEnv(fakeEnv("/tmp/ambient"));
  assert.equal(getEnv().rootPath, "/tmp/ambient", "getEnv() resolves the ambient runtime");
  clearCoreEnv();
}

// ---------------------------------------------------------------------------
// 4. A real tool run resolves the CALLING runtime's env (two runtimes in flight)
// ---------------------------------------------------------------------------
{
  const makeNodeEnv = (root) => ({
    rootPath: root,
    fs: {
      exists: async (p) => {
        try {
          statSync(join(root, p));
          return true;
        } catch {
          return false;
        }
      },
      readdir: async (p) =>
        readdirSync(join(root, p)).map((name) => {
          const s = statSync(join(root, p, name));
          return { name, type: s.isDirectory() ? "directory" : "file", size: s.size, mtime: s.mtime };
        }),
      stat: async (p) => {
        const s = statSync(join(root, p));
        return { isDirectory: s.isDirectory(), isFile: s.isFile(), size: s.size, mtime: s.mtime };
      },
      readFile: async () => "",
      writeFile: async () => {},
      mkdir: async () => {},
      remove: async () => {},
    },
    path: { resolve: (...a) => a.join("/"), join: (...a) => a.join("/"), extname: (p) => p.slice(p.lastIndexOf(".")) },
    getPlatform: async () => "linux",
    getArch: async () => "x64",
    getEnv: async () => ({}),
    homedir: async () => root,
    runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    fetch: async () => new Response(""),
  });

  const rootA = mkdtempSync(join(tmpdir(), "rt-inst-a-"));
  const rootB = mkdtempSync(join(tmpdir(), "rt-inst-b-"));
  writeFileSync(join(rootA, "a-only.txt"), "A");
  writeFileSync(join(rootB, "b-only.txt"), "B");

  const agentA = await CodentAgent.create({ env: makeNodeEnv(rootA), name: "A" });
  const agentB = await CodentAgent.create({ env: makeNodeEnv(rootB), name: "B" });
  const tool = createListFileTool();

  const [outA, outB] = await Promise.all([
    tool.execute({ path: "." }, { context: { agentId: "a", coreEnv: agentA.getEnv() }, toolCallId: "a" }),
    tool.execute({ path: "." }, { context: { agentId: "b", coreEnv: agentB.getEnv() }, toolCallId: "b" }),
  ]);
  const sa = JSON.stringify(outA);
  const sb = JSON.stringify(outB);
  assert.ok(sa.includes("a-only.txt") && !sa.includes("b-only.txt"), "runtime A's tool lists only A's workspace");
  assert.ok(sb.includes("b-only.txt") && !sb.includes("a-only.txt"), "runtime B's tool lists only B's workspace");

  await agentA.dispose();
  await agentB.dispose();
  rmSync(rootA, TEMP_RM_OPTIONS);
  rmSync(rootB, TEMP_RM_OPTIONS);
}

// ---------------------------------------------------------------------------
// 5. A managed agent on a second runtime loads ITS OWN project instructions
//
// The ambient-reads bug this guards: project-instruction loading used the process-global
// getEnv(), so runtime B (a different root) either loaded A's AGENTS.md or nothing. This
// creates a real managed agent on each runtime and asserts each reads its own root.
// ---------------------------------------------------------------------------
{
  const realEnv = (root) => {
    // `isAbsolute` (node:path), not `startsWith("/")`: on Windows `root` is `C:\...`,
    // so a POSIX-only check would treat core's already-absolute memory/log paths as
    // relative and re-join the root onto itself.
    const abs = (p) => (isAbsolute(p) ? p : join(root, p));
    return {
      rootPath: root,
      path: {
        resolve: (...a) => a.join("/"),
        join: (...a) => a.join("/"),
        dirname: (p) => p.slice(0, p.lastIndexOf("/")) || "/",
        basename: (p, ext) => {
          const b = p.split("/").pop() ?? p;
          return ext && b.endsWith(ext) ? b.slice(0, -ext.length) : b;
        },
        extname: (p) => p.slice(p.lastIndexOf(".")),
        isAbsolute: (p) => p.startsWith("/"),
        normalize: (p) => p,
        parse: (p) => {
          const base = p.split("/").pop() ?? "";
          const i = base.lastIndexOf(".");
          return { root: "", dir: "", base, name: i > 0 ? base.slice(0, i) : base, ext: i > 0 ? base.slice(i) : "" };
        },
        getSep: () => "/",
      },
      fs: {
        exists: async (p) => existsSync(abs(p)),
        readdir: async (p) =>
          readdirSync(abs(p)).map((name) => {
            const s = statSync(join(abs(p), name));
            return { name, type: s.isDirectory() ? "directory" : "file", size: s.size, mtime: s.mtime };
          }),
        stat: async (p) => {
          const s = statSync(abs(p));
          return { isDirectory: s.isDirectory(), isFile: s.isFile(), size: s.size, mtime: s.mtime };
        },
        readFile: async (p) => readFileSync(abs(p), "utf-8"),
        writeFile: async (p, content) => {
          mkdirSync(dirname(abs(p)), { recursive: true });
          writeFileSync(abs(p), content);
        },
        mkdir: async (p) => mkdirSync(abs(p), { recursive: true }),
        remove: async (p) => rmSync(abs(p), TEMP_RM_OPTIONS),
        appendFile: async (p, content) => {
          mkdirSync(dirname(abs(p)), { recursive: true });
          appendFileSync(abs(p), content);
        },
      },
      getPlatform: async () => "linux",
      getArch: async () => "x64",
      getEnv: async () => ({}),
      homedir: async () => root,
      runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      fetch: async () => new Response(""),
    };
  };

  const rootA = mkdtempSync(join(tmpdir(), "rt-managed-a-"));
  const rootB = mkdtempSync(join(tmpdir(), "rt-managed-b-"));
  writeFileSync(join(rootA, "AGENTS.md"), "# Project A\n\nA-ONLY-MARKER\n");
  writeFileSync(join(rootB, "AGENTS.md"), "# Project B\n\nB-ONLY-MARKER\n");

  const agentA = await CodentAgent.create({
    env: realEnv(rootA),
    name: "A",
    direct: { model: "m-a", style: "openai", baseURL: "http://a", apiKey: "ka" },
  });
  const agentB = await CodentAgent.create({
    env: realEnv(rootB),
    name: "B",
    direct: { model: "m-b", style: "openai", baseURL: "http://b", apiKey: "kb" },
  });

  const { session: sessionB } = await agentB.createSession({ name: "b", model: "m-b" });
  const managedB = agentB.getManager()?.getAgent(sessionB.id);
  assert.ok(managedB, "runtime B created a managed agent");
  assert.equal(managedB.getCoreEnv().rootPath, rootB, "the managed agent reads its runtime root");
  const docB = managedB.getAgentDocContent();
  assert.ok(docB && docB.includes("B-ONLY-MARKER"), "runtime B loads its own AGENTS.md");
  assert.ok(!docB.includes("A-ONLY-MARKER"), "runtime B does not load runtime A's AGENTS.md");

  await agentA.dispose();
  await agentB.dispose();
  rmSync(rootA, TEMP_RM_OPTIONS);
  rmSync(rootB, TEMP_RM_OPTIONS);
}

// ---------------------------------------------------------------------------
// N. The runtime carries the model read (and never resolves it again)
// ---------------------------------------------------------------------------
//
// "Which models are available?" is read by every host (TUI, ACP). The runtime is the one object both hold,
// so it carries the pipeline's result (`loadModels`) and exposes it — a host projecting this cannot disagree
// with another host, and no read triggers a second resolution (which is how the ACP host ended up with no
// catalog on the remote-provider plane while the TUI had one).
{
  const read = {
    entries: [
      {
        type: "direct",
        style: "openai",
        baseURL: "https://example.test/v1",
        apiKey: "sk-secret",
        models: ["a/one", "b/two"],
      },
    ],
  };
  const agent = await CodentAgent.create({ env: fakeEnv("/workspaces/models"), models: read });
  assert.equal(agent.readModels(), read, "readModels() returns the SAME read it was created with");
  assert.equal(
    Object.hasOwn(agent.readModels(), "active"),
    false,
    "the read is the CATALOG — which model runs is the session's, not the runtime's"
  );
  assert.deepEqual(
    agent.readModels().entries[0].models,
    ["a/one", "b/two"],
    "entry lists travel unchanged (readers project them, never repair them)"
  );

  const bare = await CodentAgent.create({ env: fakeEnv("/workspaces/models") });
  assert.equal(bare.readModels(), undefined, "no read supplied ⇒ undefined, never an invented list");
  assert.notEqual(agent.readModels(), bare.readModels(), "two runtimes do not share one read");

  await agent.dispose();
  await bare.dispose();
}

console.log("agent-runtime-instances validation passed");
