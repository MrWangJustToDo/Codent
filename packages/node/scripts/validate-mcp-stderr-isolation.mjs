import assert from "node:assert/strict";

import { createNodeEnv } from "../dist/index.mjs";

const marker = "CODENT_MCP_STARTUP_STDERR_MARKER";
const transport = createNodeEnv({ rootPath: process.cwd() }).createMCPStdioTransport({
  command: process.execPath,
  args: ["-e", `process.stderr.write(${JSON.stringify(marker)}); setTimeout(() => {}, 1000);`],
  env: {},
});

assert.ok(transport && typeof transport === "object", "Node env creates an MCP stdio transport");
await transport.start();
const stderr = transport.stderr;
assert.ok(stderr && typeof stderr.on === "function", "MCP child stderr is piped instead of inherited");

const received = await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error("timed out waiting for MCP startup stderr")), 3000);
  stderr.on("data", (chunk) => {
    const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    if (!text.includes(marker)) return;
    clearTimeout(timer);
    resolve(text);
  });
});

assert.match(String(received), new RegExp(marker));
await transport.close();
console.log("mcp-stderr-isolation validation passed");
