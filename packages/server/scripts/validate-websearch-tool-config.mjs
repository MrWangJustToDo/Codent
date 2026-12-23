/**
 * Remote-session create must carry websearch `toolConfig` to the server-side agent loop
 * (spec: "Remote-session create carries tool configuration").
 *
 * The gap this guards: the server's `POST /api/agent` schema accepted `toolConfig`, but the
 * client host (`createRemoteAgentSessionHost`) assembled the body field-by-field and never
 * sent it — so a remote-session client's websearch keys were silently dropped and the
 * server silently used its own defaults. Asserting the request *shape* would not have caught
 * it; this boots the real server and inspects the created agent's effective tool config.
 *
 * Run: pnpm --filter @codent/server run validate:websearch-tool-config
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TEMP_RM_OPTIONS } from "../../core/scripts/helpers/temp-cleanup.mjs";

const root = mkdtempSync(join(tmpdir(), "websearch-toolconfig-http-"));
process.env.ROOT_PATH = root;
process.env.SERVER_PORT = "0";
process.env.SANDBOX_ENV = "native";

const serverModel = "websearch-server-model";
const serverModelName = "Server catalog label";
const configDir = join(root, ".agents", "config");
mkdirSync(configDir, { recursive: true });
writeFileSync(
  join(configDir, "models.json"),
  JSON.stringify({
    models: [
      {
        type: "direct",
        style: "openai",
        models: [serverModel],
        modelInfoOverrides: { [serverModel]: { name: serverModelName } },
      },
    ],
  })
);

const { createServer, getServerManager } = await import("../dist/index.mjs");
const { createRemoteAgentSessionHost } = await import("../dist/remote-session-host.mjs");

const WEBSEARCH = {
  braveApiKey: "brave-secret-from-client",
  parallelApiKey: "parallel-secret-from-client",
  provider: "parallel",
};

// The remote host assembles the create body by hand. Assert the optional session
// fields declared by `AgentSessionCreateOptions` actually cross the client boundary;
// the server schema accepts them too (unknown fields are silently stripped by Zod).
{
  const originalFetch = globalThis.fetch;
  let body;
  globalThis.fetch = async (_url, init) => {
    body = JSON.parse(init.body);
    return new Response(JSON.stringify({ id: "probe-agent", snapshot: { agentId: "probe-agent", messages: [] } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  try {
    const probeHost = createRemoteAgentSessionHost({ baseUrl: "http://probe.invalid" });
    await probeHost.create({
      name: "probe",
      model: "probe-model",
      mcpServers: { demo: { command: "demo-mcp" } },
      builtins: { lsp: false, skills: false },
      modelInfo: { id: "probe-model", name: "Probe", style: "openai", apiModel: "probe-model" },
    });
    await assert.rejects(
      () =>
        probeHost.create({
          name: "probe-extensions",
          model: "probe-model",
          extensions: [{ create: () => ({ id: "x", name: "x", version: "1", description: "", activate() {} }) }],
        }),
      /In-process extensions are not supported/,
      "a remote host must reject in-process extension factories explicitly"
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.deepEqual(body.mcpServers, { demo: { command: "demo-mcp" } }, "mcpServers must cross the HTTP boundary");
  assert.deepEqual(body.builtins, { lsp: false, skills: false }, "builtins must cross the HTTP boundary");
  assert.equal(body.modelInfo?.id, "probe-model", "modelInfo must cross the HTTP boundary");
}

const server = createServer();
await new Promise((resolve) => setTimeout(resolve, 400));
const address = server.address();
const port = typeof address === "object" && address ? address.port : 0;
assert.ok(port > 0, "server must listen on an ephemeral port");
const baseUrl = `http://127.0.0.1:${port}`;

try {
  const host = createRemoteAgentSessionHost({ baseUrl });

  // ── 1. A create WITH toolConfig must reach the server-side agent's config ──
  {
    const { session } = await host.create({
      name: "toolconfig-agent",
      model: "client-model",
      modelBaseURL: "https://client-model.example/v1",
      maxConcurrentTasks: 7,
      toolConfig: { websearch: WEBSEARCH },
      builtins: { lsp: false, skills: false },
      modelInfo: { id: "client-model", name: "Client Model", style: "openai", apiModel: "client-model" },
    });
    const snapshot = session.getSnapshot();
    const agent = getServerManager().getAgent(snapshot.agentId);
    assert.ok(agent, "the server must own an agent for the created id");
    const effective = agent.config.toolConfig?.websearch;
    assert.ok(effective, "the server-side agent must carry a websearch tool config");
    assert.equal(effective.provider, WEBSEARCH.provider, "provider preference must be forwarded");
    assert.equal(effective.braveApiKey, WEBSEARCH.braveApiKey, "brave key must be forwarded");
    assert.equal(effective.parallelApiKey, WEBSEARCH.parallelApiKey, "parallel key must be forwarded");
    assert.equal(agent.config.maxConcurrentTasks, 7, "maxConcurrentTasks must be forwarded to the server-side agent");
    assert.equal(agent.getModelInfo()?.id, "client-model", "matching client metadata reaches the direct agent");
    assert.equal(agent.getModelInfo()?.name, "Client Model");
    assert.equal(agent.config.lsp, false, "builtins.lsp must reach the server-side agent");
    assert.equal(agent.config.skills, false, "builtins.skills must reach the server-side agent");
  }

  // ── 2. A create WITHOUT toolConfig keeps the server default (no leakage from case 1) ──
  {
    const { session } = await host.create({
      name: "no-toolconfig-agent",
      model: serverModel,
      modelInfo: { id: serverModel, name: "Untrusted client label", style: "openai", apiModel: serverModel },
    });
    const agent = getServerManager().getAgent(session.getSnapshot().agentId);
    assert.ok(agent);
    const effective = agent.config.toolConfig?.websearch;
    assert.equal(effective?.provider, undefined, "no client toolConfig → no forwarded provider");
    assert.equal(effective?.braveApiKey, undefined, "no client toolConfig → no forwarded key");
    assert.equal(agent.config.maxConcurrentTasks, undefined, "no client cap → server default");
    assert.equal(agent.getModelInfo()?.name, serverModelName, "a server-owned connection uses server metadata");
  }

  console.log("websearch toolConfig forwarding validation passed");
} finally {
  await new Promise((resolve) => server.close(resolve));
  rmSync(root, TEMP_RM_OPTIONS);
}
