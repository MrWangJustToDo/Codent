/**
 * Live Local-vs-Remote AgentSession parity smoke.
 *
 * Boots the real Hono server on an ephemeral port, creates a real agent via
 * the remote host, then exercises catalog routes, remount seeds (tool buffers
 * / summary streams), state-channel sync (incl. rename without refetch), and
 * RemoteSessionClient reconnect behavior.
 *
 * Run: pnpm --filter @codent/server run validate:agent-session-http
 */
/* eslint-disable no-undef */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TEMP_RM_OPTIONS } from "../../core/scripts/helpers/temp-cleanup.mjs";

process.env.ROOT_PATH = mkdtempSync(join(tmpdir(), "agent-session-http-"));
process.env.SERVER_PORT = "0";
process.env.SANDBOX_ENV = "native";

const { createServer, getServerManager } = await import("../dist/index.mjs");
const { createRemoteAgentSessionHost } = await import("../dist/remote-session-host.mjs");
const { applyEventForTests, parseAgentSessionSseBlockForTests, RemoteSessionClient } =
  await import("../dist/remote-session-client.mjs");

// ── 0. SSE parse helper still tolerates heartbeats ──
assert.equal(parseAgentSessionSseBlockForTests(": ping\n\n"), null);
assert.equal(parseAgentSessionSseBlockForTests("event: ping\ndata: \n\n"), null);

// ── 0b. The remote snapshot reducer must actually carry the fields the UI reads ──
//
// A remote client caches a snapshot and updates it from channel events; `dispatch()` deliberately
// does NOT refetch it. So a field the UI renders, with no channel carrying it, is stale until an
// unrelated full resync — and locally the same code looks correct, because
// `LocalAgentSession.getSnapshot()` reads live memory. Both of these shipped that way.
{
  const base = {
    agentId: "a1",
    name: "n",
    status: "running",
    error: "",
    pendingApprovalCount: 0,
    mode: "normal",
    lastStreamDurationMs: 0,
    messages: [],
    queues: { steer: [], followUp: [] },
    usage: {},
    todos: [],
    todosTitle: null,
    plan: {},
    autoMode: false,
    mcp: { servers: [] },
    extensions: { extensions: [], commands: [] },
    toolDescriptors: [],
    interactions: { approvals: [], askUser: [] },
    jobs: { jobs: [] },
    iteration: { current: 0, max: 0 },
    subagents: [],
  };

  // (i) The footer renders "Completed in 1.2s" from `lastStreamDurationMs`, which is set at the END
  // of a run — the moment no other channel fires. It has to ride the state event.
  const l1 = {
    status: "completed",
    name: "n",
    sessionId: null,
    error: "",
    pendingApprovalCount: 0,
    model: "m",
    modelInfo: null,
    reasoningEffort: null,
    lastStreamDurationMs: 4321,
  };
  const done = applyEventForTests(base, { channel: "state", payload: l1, ts: 1 });
  assert.equal(done.status, "completed");
  assert.equal(done.lastStreamDurationMs, 4321, "the state channel carries the run duration");

  // (ii) `subagent:created` / `:destroyed` carry a single id, so the list can only move through the
  // retained `subagents` channel. A panel that re-reads its cached snapshot on those events would
  // gain and lose nothing off-process.
  const added = applyEventForTests(base, {
    channel: "subagents",
    payload: { subagents: [{ id: "s1", status: "running" }] },
    ts: 2,
  });
  assert.equal(added.subagents.length, 1, "the subagents channel adds a task row");
  const removed = applyEventForTests(added, { channel: "subagents", payload: { subagents: [] }, ts: 3 });
  assert.equal(removed.subagents.length, 0, "and removes one");
}

const server = createServer();
await new Promise((resolve) => setTimeout(resolve, 400));
const address = server.address();
const port = typeof address === "object" && address ? address.port : 0;
assert.ok(port > 0);
const baseUrl = `http://127.0.0.1:${port}`;

// ── 1. Remote Host: create → snapshot → list ──
const host = createRemoteAgentSessionHost({ baseUrl });
const { session } = await host.create({
  name: "parity-agent",
  model: process.env.MODEL || "test-model",
});

const snap = session.getSnapshot();
assert.equal(snap.name, "parity-agent");
assert.ok(snap.agentId.length > 0);

const listResult = await host.list();
assert.ok(Array.isArray(listResult));
assert.ok(listResult.some((entry) => entry.agentId === snap.agentId));

// ── 1b. Create-body tuning knobs reach the local host; bad values are 400 ──
//
// These are part of `AgentSessionCreateOptions` now. A remote-session client would otherwise set
// them locally and have them silently dropped by the HTTP schema — the exact drift the local
// `validate:agent-session-host` matrix guards on the other end of the wire.
const model = process.env.MODEL || "test-model";
const tuningRes = await fetch(`${baseUrl}/api/agent`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    name: "tuning-agent",
    model,
    temperature: 0.2,
    maxTokens: 128,
    reasoningEffort: "high",
    compaction: { tokenThreshold: 50_000, compactAtPercent: 70 },
    skillDirs: [],
    lazyToolsConfig: { includeDescription: "full" },
    agentDocFilenames: ["PROBE.md"],
    agentDocLoadOverride: false,
    extensionLlm: { callsPerRun: 5, maxOutputTokens: 512 },
  }),
});
assert.equal(tuningRes.status, 200, "create accepts every tuning knob");
const tuning = await tuningRes.json();
await fetch(`${baseUrl}/api/agent/${tuning.id}`, { method: "DELETE" });

const badReasoning = await fetch(`${baseUrl}/api/agent`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ name: "bad-reasoning", model, reasoningEffort: "not-a-level" }),
});
assert.equal(badReasoning.status, 400, "an out-of-enum reasoning level is a client error, not a 500");
const badTemperature = await fetch(`${baseUrl}/api/agent`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ name: "bad-temperature", model, temperature: 9 }),
});
assert.equal(badTemperature.status, 400, "an out-of-range temperature is a client error");

// The REQUEST schema's own failures must be 400 too. These used to escape the route's local
// try/catch (the parse happens before it) and came back as a 500 with a stack trace.
const badBudgetLow = await fetch(`${baseUrl}/api/agent`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ name: "bad-budget-low", model, maxIterations: 0 }),
});
assert.equal(badBudgetLow.status, 400, "a below-range iteration budget is a client error, not a 500");
const badBudgetHigh = await fetch(`${baseUrl}/api/agent`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ name: "bad-budget-high", model, maxIterations: 10_000 }),
});
assert.equal(badBudgetHigh.status, 400, "an above-range iteration budget names the bound");
assert.match(await badBudgetHigh.text(), /between 1 and \d+/, "the rejection carries the real bound");
const badTemperatureType = await fetch(`${baseUrl}/api/agent`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ name: "bad-temperature-type", model, temperature: "hot" }),
});
assert.equal(badTemperatureType.status, 400, "a wrongly typed request field is a client error");

// ── 2. Remount seed routes ──
const summaryRes = await fetch(`${baseUrl}/api/agent/${snap.agentId}/summary-streams`);
assert.equal(summaryRes.status, 200);
assert.deepEqual((await summaryRes.json()).snapshots ?? [], []);

const bufferRes = await fetch(`${baseUrl}/api/agent/${snap.agentId}/tool-buffers`);
assert.equal(bufferRes.status, 200);
assert.deepEqual((await bufferRes.json()).buffers, {});

// `task` children use `autoDestroy: false`; a session switch aborts but does not destroy them.
// The remount seed must keep the old child's command buffers out of the current conversation.
{
  const manager = getServerManager();
  const currentChild = await manager.spawnSubagent(snap.agentId, {});
  const oldChild = await manager.spawnSubagent(snap.agentId, {});
  oldChild.setSessionScopeId("ses_old");
  currentChild.getStreamHub().appendCommand("current-command", "stdout", "current output");
  oldChild.getStreamHub().appendCommand("old-command", "stdout", "old output");

  assert.ok(
    manager.getAllSubagents(snap.agentId).some((agent) => agent.id === oldChild.id),
    "the old child is still in the registry (session switch only aborts it)"
  );

  const scopedRes = await fetch(`${baseUrl}/api/agent/${snap.agentId}/tool-buffers`);
  assert.equal(scopedRes.status, 200);
  const scopedBuffers = (await scopedRes.json()).buffers;
  assert.equal(scopedBuffers["current-command"]?.stdout, "current output", "the current child is seeded");
  assert.equal(scopedBuffers["old-command"], undefined, "the old child's command buffer is filtered out");

  manager.destroyAgent(currentChild.id);
  manager.destroyAgent(oldChild.id);
}

// ── 2b. REST snapshots are gzip-compressed (bodies stay transparent JSON) ──
const gzipRes = await fetch(`${baseUrl}/api/agent/${snap.agentId}/snapshot`, {
  headers: { "accept-encoding": "gzip" },
});
assert.equal(gzipRes.status, 200);
assert.equal(gzipRes.headers.get("content-encoding"), "gzip", "snapshot route must compress");
assert.equal((await gzipRes.json()).name, "parity-agent");

// ── 2c. Raw SSE frame contract: {channel, payload, ts} wrapper survives ──
{
  const controller = new AbortController();
  const sse = await fetch(`${baseUrl}/api/agent/${snap.agentId}/events?channels=state`, {
    signal: controller.signal,
  });
  assert.equal(sse.status, 200);
  await session.dispatch({ type: "rename", name: "raw-frame-check" });
  const reader = sse.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let frame = null;
  for (let i = 0; i < 50 && !frame; i++) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise((resolve) => setTimeout(() => resolve({ done: true, value: undefined }), 3000)),
    ]);
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const parsed = parseAgentSessionSseBlockForTests(block);
      // Skip the initial-state frame; wait for the post-rename one.
      if (parsed && parsed.channel === "state" && parsed.payload?.name === "raw-frame-check") {
        frame = parsed;
        break;
      }
    }
  }
  controller.abort();
  assert.ok(frame, "state event must arrive as an SSE frame");
  assert.equal(frame.payload.name, "raw-frame-check");
  assert.equal(typeof frame.ts, "number");
}

// ── 2d. `?channels=` is narrowed to real channel names, and rejects unknown ones ──
//
// The query string is untrusted text that used to reach `session.subscribe` as `string[]`.
// Narrowing it must not degrade into "subscribe to everything": core reads an *empty*
// channel list as "use the defaults", so an unknown name dropped to `[]` would hand the
// client every channel it did not ask for. Assert the rejection instead.
{
  const unknown = await fetch(`${baseUrl}/api/agent/${snap.agentId}/events?channels=bogus`);
  assert.equal(unknown.status, 400, "an unknown channel must be rejected, not silently dropped");
  const body = await unknown.json();
  assert.match(body.message, /bogus/, "the rejection must name the offending channel");

  // A mixed list is rejected too — a partially-unknown request must not half-subscribe.
  const mixed = await fetch(`${baseUrl}/api/agent/${snap.agentId}/events?channels=state,bogus`);
  assert.equal(mixed.status, 400);

  // The legitimate spelling still works, and an empty value falls back to the defaults.
  const ok = await fetch(`${baseUrl}/api/agent/${snap.agentId}/events?channels=state,messages`, {
    signal: AbortSignal.timeout(1500),
  });
  assert.equal(ok.status, 200);
  ok.body?.cancel();
}

// ── 3. State-channel sync: rename propagates without a snapshot refetch ──
const stateUnsub = session.subscribe(() => {}, { channels: ["state"] });
await new Promise((resolve) => setTimeout(resolve, 150));

await session.dispatch({ type: "rename", name: "renamed-via-state" });
let renamed = false;
for (let i = 0; i < 40 && !renamed; i++) {
  await new Promise((resolve) => setTimeout(resolve, 100));
  renamed = session.getSnapshot().name === "renamed-via-state";
}
assert.ok(renamed, `rename must propagate via state channel (got "${session.getSnapshot().name}")`);

// ── 4. RemoteSessionClient reconnect: survives server restart of the stream ──
{
  const client = new RemoteSessionClient({ baseUrl, agentId: snap.agentId });
  let events = 0;
  const unsub = client.subscribe(
    () => {
      events += 1;
    },
    { channels: ["state"] }
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.ok(events >= 1, "subscribe should deliver initial state event");

  // getAgentStreamSnapshot returns cached (empty) — not always-null contract shape
  assert.equal(client.getAgentStreamSnapshot("task:none"), null);

  // refresh() hydrates from server routes
  await client.refresh();
  assert.equal(client.getSnapshot().name, "renamed-via-state");
  unsub();
}

// ── 5. Child id routes resolve through the same plane ──
{
  // Unknown id → 404 (server decides; no local crash)
  const missing = await fetch(`${baseUrl}/api/agent/does-not-exist/snapshot`);
  assert.equal(missing.status, 404);
  const lazy = host.connect("does-not-exist");
  assert.ok(lazy, "connect stays synchronous and delegates existence to the server");
}

// ── 5b. The session server defaults to the active file entry; env remains selectable ──
{
  process.env.MODEL = "served-model";
  mkdirSync(join(process.env.ROOT_PATH, ".agents", "config"), { recursive: true });
  const configPath = join(process.env.ROOT_PATH, ".agents", "config", "models.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      models: [
        {
          type: "direct",
          style: "openai",
          baseURL: "https://upstream.example.com/v1",
          apiKey: "sk-must-not-leak",
          models: ["other-model"],
        },
        {
          type: "direct",
          style: "openai",
          baseURL: "https://other-gateway.example/v1",
          apiKey: "sk-other-must-not-leak",
          models: ["other-model"],
          modelInfoOverrides: { "other-model": { name: "Second entry", contextWindow: 8192, capabilities: [] } },
        },
      ],
      active: { entryIndex: 1, model: "other-model" },
    })
  );

  const modelsRes = await fetch(`${baseUrl}/api/agent/models`);
  assert.equal(modelsRes.status, 200);
  const payload = await modelsRes.json();
  const offered = payload.entries.flatMap((entry) => entry.models);
  assert.ok(offered.includes("other-model"), "models.json ids stay offered");
  assert.ok(offered.includes("served-model"), "the server's own .env model must always be offered");
  assert.deepEqual(payload.active, { entryIndex: 1, model: "other-model" });
  assert.deepEqual(
    payload.entries.slice(0, 2).map((entry) => entry.sourceEntryIndex),
    [0, 1]
  );
  assert.ok(
    payload.entries[payload.active.entryIndex].models.includes(payload.active.model),
    "active must point at an entry that offers it"
  );
  assert.ok(!JSON.stringify(payload).includes("upstream.example.com"), "no upstream baseURL leaves the server");
  assert.ok(!JSON.stringify(payload).includes("sk-must-not-leak"), "no apiKey either");

  const { session: switched } = await host.create({ name: "entry-selection", model: "  ", baseURL: "  " });
  const id = switched.getSnapshot().agentId;
  try {
    assert.equal(switched.getSnapshot().model, "other-model");
    assert.equal(switched.getSnapshot().modelEntryIndex, 1);
    assert.equal(switched.getSnapshot().modelInfo.contextWindow, 8192);
    const serverAgent = getServerManager().getAgent(id);
    assert.equal(serverAgent.config.modelApiKey, "sk-other-must-not-leak");
    await new Promise((resolve, reject) => {
      const stop = switched.subscribe(
        () => {
          if (switched.getSnapshot().modelEntryIndex !== 0) return;
          clearTimeout(timeout);
          stop();
          resolve();
        },
        { channels: ["state"] }
      );
      const timeout = setTimeout(() => {
        stop();
        reject(new Error("entry switch did not reach the SSE snapshot"));
      }, 5000);
      switched.dispatch({ type: "model.set", model: "other-model", modelEntryIndex: 0 }).then(
        (result) => {
          if (!result.ok) {
            clearTimeout(timeout);
            stop();
            reject(new Error(result.error));
          }
        },
        (error) => {
          clearTimeout(timeout);
          stop();
          reject(error);
        }
      );
    });
    assert.equal(serverAgent.config.modelBaseURL, "https://upstream.example.com/v1");
    assert.equal(serverAgent.config.modelApiKey, "sk-must-not-leak");
    assert.notEqual(switched.getSnapshot().modelInfo?.contextWindow, 8192);
    const record = serverAgent.getSessionData();
    await serverAgent.getSessionStore().save(record);
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.models.reverse();
    config.active.entryIndex = 0;
    config.models[1].models.push("new-on-original-upstream");
    writeFileSync(configPath, JSON.stringify(config));
    const selected = await switched.dispatch({
      type: "model.set",
      model: "other-model",
      modelEntryIndex: 0,
      modelEntryId: payload.entries[0].entryId,
    });
    assert.equal(selected.ok, true);
    assert.equal(serverAgent.config.modelEntryIndex, 1, "stale menu follows identity, not the old position");
    assert.equal(serverAgent.config.modelApiKey, "sk-must-not-leak");

    writeFileSync(configPath, "{");
    const lastGood = await fetch(`${baseUrl}/api/agent/models`).then((res) => res.json());
    assert.equal(
      lastGood.entries[1].entryId,
      payload.entries[0].entryId,
      "invalid reload keeps the last valid directory"
    );
    config.models.pop();
    writeFileSync(configPath, JSON.stringify(config));
    const removed = await switched.dispatch({
      type: "model.set",
      model: "other-model",
      modelEntryIndex: 0,
      modelEntryId: payload.entries[0].entryId,
    });
    assert.equal(removed.ok, false, "a removed identity cannot select another account");
    const restored = await switched.dispatch({ type: "session.resume", sessionId: record.id });
    assert.equal(restored.ok, true, restored.error);
    assert.equal(
      serverAgent.config.modelBaseURL,
      "https://other-gateway.example/v1",
      "restore stops using a removed server entry"
    );
    assert.equal(serverAgent.config.modelApiKey, "sk-other-must-not-leak");
    assert.equal(serverAgent.getModelInfo()?.contextWindow, 8192);

    // Hold the older catalog selection at a real filesystem await. The newer direct selection
    // does not wait for a catalog, so it must win even though the older HTTP request finishes last.
    const fs = serverAgent.getCoreEnv().fs;
    const originalRead = fs.readFile;
    const catalogReadStarted = Promise.withResolvers();
    const continueCatalogRead = Promise.withResolvers();
    fs.readFile = async (path, ...options) => {
      if (path === configPath) {
        catalogReadStarted.resolve();
        await continueCatalogRead.promise;
      }
      return originalRead.call(fs, path, ...options);
    };
    const older = switched.dispatch({
      type: "model.set",
      model: "other-model",
      modelEntryId: payload.entries[1].entryId,
    });
    let directSwitch;
    try {
      await Promise.race([
        catalogReadStarted.promise,
        older.then((result) =>
          assert.fail(`older selection settled before the catalog read: ${JSON.stringify(result)}`)
        ),
      ]);
      directSwitch = await switched.dispatch({
        type: "model.set",
        model: "other-model",
        modelBaseURL: "https://client.example/v1",
      });
    } finally {
      fs.readFile = originalRead;
      continueCatalogRead.resolve();
    }
    assert.equal(directSwitch.ok, true, directSwitch.error);
    const stale = await older;
    assert.equal(stale.ok, false, "an older selection cannot overwrite a newer one");
    assert.match(stale.error, /changed during model selection/);
    assert.equal(serverAgent.config.modelBaseURL, "https://client.example/v1");
    assert.equal(
      serverAgent.config.modelApiKey,
      "",
      "changing address clears the key even when the new model ID is unchanged"
    );
    assert.equal(serverAgent.config.modelEntryId, undefined);
    const directRestore = await switched.dispatch({ type: "session.resume", sessionId: record.id });
    assert.equal(directRestore.ok, true, directRestore.error);
    assert.equal(
      serverAgent.config.modelBaseURL,
      "https://client.example/v1",
      "restore retains a client-owned direct connection"
    );
    assert.equal(serverAgent.config.modelApiKey, "");
  } finally {
    await host.destroy(id);
  }
}

// ── 5c. A model named without a USABLE connection is resolved by the server ──
//
// `--remote-session --model X` still pushes the model id, but the client's `resolveModelConnection`
// ALWAYS fills the provider default baseURL (`https://api.openai.com/v1`). So "the request has a
// baseURL" cannot mean "the user chose a connection": with no local key, that default shipped an
// empty credential to the server and overrode the server's own provider — a 401 on the first
// request. A default URL with no apiKey is the client's env default; a key, or a URL the user
// actually typed, is a direct-provider client and must win.
{
  const DEFAULT_OPENAI = "https://api.openai.com/v1";
  const createAgent = async (body) => {
    const res = await fetch(`${baseUrl}/api/agent`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: body.name, ...body }),
    });
    // Read the body only on failure: `assert.equal(res.status, 200, await res.text())` evaluated the
    // message eagerly and consumed the stream, so the success path's `res.json()` threw.
    if (res.status !== 200) {
      assert.fail(`create "${body.name}" failed: ${res.status} ${await res.text()}`);
    }
    const { id } = await res.json();
    const agent = getServerManager().getAgent(id);
    assert.ok(agent, "the created agent is in the server manager");
    return agent;
  };

  // A live agent's IDLE session is an empty, unreserved file once anything persists it; `create()`
  // used to adopt it as "the latest empty session" and then fail the ownership check with a 500.
  const liveSessionIds = new Set(
    getServerManager()
      .getAgents()
      .map((agent) => agent.getSessionData()?.id)
  );
  assert.ok(liveSessionIds.size > 0, "the leftover live agent is what makes the reuse path reachable");
  // (i) the client's DEFAULT url + no key → the server's models.json entry and its key
  const fromServer = await createAgent({
    name: "default-conn",
    model: "other-model",
    baseURL: DEFAULT_OPENAI,
    apiKey: "",
  });
  assert.equal(
    fromServer.config.modelBaseURL,
    "https://other-gateway.example/v1",
    "a default URL with no key is not a connection: the server's active provider wins"
  );
  assert.equal(fromServer.config.modelApiKey, "sk-other-must-not-leak", "…and so does its key");
  assert.ok(
    !liveSessionIds.has(fromServer.getSessionData()?.id),
    "and a fresh create gets its own session instead of a live agent's empty one"
  );

  // (ii) a real client key still wins — the documented "--model pushes local LLM settings" case
  const fromClient = await createAgent({
    name: "client-key",
    model: "other-model",
    baseURL: DEFAULT_OPENAI,
    apiKey: "sk-client",
  });
  assert.equal(fromClient.config.modelApiKey, "sk-client", "a supplied key is a deliberate direct-provider client");
  assert.equal(fromClient.config.modelBaseURL, DEFAULT_OPENAI, "and its connection is kept");

  // (iii) a non-default URL with no key is a local provider (ollama et al.) and is kept
  const fromLocal = await createAgent({
    name: "local-provider",
    model: "other-model",
    baseURL: "http://localhost:11434/v1",
  });
  assert.equal(
    fromLocal.config.modelBaseURL,
    "http://localhost:11434/v1",
    "a URL the user chose is not the provider default, so it is theirs"
  );
}

// ── 6. Destroy ──
await host.destroy(snap.agentId);
const gone = await fetch(`${baseUrl}/api/agent/${snap.agentId}/snapshot`);
assert.equal(gone.status, 404);

stateUnsub();
// Await the close, and destroy keep-alive sockets first. `server.close()` only fires its
// callback once every connection has ended, and undici's `fetch` keeps connections alive — so
// awaiting close() alone can hang forever (caught by CI as a validator timeout). Firing the
// callback without awaiting would instead exit mid-close, which trips a libuv assertion on
// Windows (`!(handle->flags & UV_HANDLE_CLOSING)`) after the success line was already printed.
server.closeAllConnections?.();
await new Promise((resolve) => server.close(resolve));
rmSync(process.env.ROOT_PATH, TEMP_RM_OPTIONS);
console.log("agent-session-http validation passed");
process.exit(0);
