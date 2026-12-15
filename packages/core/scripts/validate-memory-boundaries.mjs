#!/usr/bin/env node
/**
 * Memory write/read boundaries — the caps that keep a memory store from degrading silently.
 *
 * Every cap here used to be missing, and each missing one failed in the same way: the store grew,
 * the injected view did not, and nothing said so. This guard asserts, against the built package:
 *
 * - a body over the write cap is clamped ON DISK with a visible marker, and `truncated` reports it so
 *   `memory_write` can tell the model the tail was never stored (before, `memory_write` could put
 *   arbitrarily large text on disk — the only ceiling was on the read side);
 * - a description over its cap is clamped before one long line can eat the whole `MEMORY.md` budget;
 * - `MEMORY.md` names how many entries a cut hid, on BOTH the line cap and the byte cap (a silent cut
 *   leaves memories on disk that the model can no longer reach);
 * - the selection manifest is byte-bounded, ordered by importance, and says what it hid — it used to
 *   list every candidate, so its size grew with the store while the selector had the same 5 slots.
 */

import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, normalize, parse, resolve, sep } from "node:path";

import {
  createMemoryExtension,
  findRelevantMemories,
  formatRelevantMemories,
  MemoryManager,
  MemoryService,
  registerCoreEnv,
} from "../dist/dev.mjs";

import { TEMP_RM_OPTIONS } from "./helpers/temp-cleanup.mjs";

const { z } = await import("zod");

const roots = [];

/** A CoreEnv over the real filesystem, scoped to one temp root. */
function useRoot(root) {
  roots.push(root);
  registerCoreEnv({
    rootPath: root,
    path: {
      join: (...p) => join(...p),
      dirname: (p) => dirname(p),
      basename: (p, ext) => (ext ? basename(p, ext) : basename(p)),
      extname: (p) => extname(p),
      resolve: (...p) => resolve(...p),
      normalize: (p) => normalize(p),
      isAbsolute: (p) => isAbsolute(p),
      getSep: () => sep,
      parse: (p) => parse(p),
    },
    getPlatform: async () => "test",
    getArch: async () => "test",
    getEnv: async () => ({}),
    homedir: async () => root,
    byteLength: (s) => Buffer.byteLength(s, "utf-8"),
    fs: {
      readFile: async (p) => readFile(p, "utf-8"),
      stat: async (p) => {
        const s = await stat(p);
        return { size: s.size, isFile: s.isFile(), isDirectory: s.isDirectory() };
      },
      readdir: async (p) => {
        const names = await readdir(p);
        return names.map((name) => ({ name, type: "file" }));
      },
      writeFile: async (p, content) => writeFile(p, content),
      mkdir: async (p) => {
        await mkdir(p, { recursive: true });
      },
      exists: async (p) => {
        try {
          await stat(p);
          return true;
        } catch {
          return false;
        }
      },
      remove: async (p) => {
        await rm(p, TEMP_RM_OPTIONS);
      },
    },
  });
}

const newRoot = async (prefix) => {
  const root = await mkdtemp(join(tmpdir(), prefix));
  useRoot(root);
  return root;
};

const bytes = (s) => Buffer.byteLength(s, "utf-8");

/** Split a stored memory file into its frontmatter scalars and its body. */
function parseStored(raw) {
  const match = /^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/.exec(raw);
  assert.ok(match, "stored memory has frontmatter and a body");
  const fields = {};
  for (const line of match[1].split("\n")) {
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    fields[line.slice(0, idx).trim()] = line
      .slice(idx + 1)
      .trim()
      .replace(/^"|"$/g, "");
  }
  return { fields, body: match[2] };
}

// ============================================================================
// 1. A body past the write cap is clamped on disk, with a marker, and flagged
// ============================================================================
{
  const root = await newRoot("codent-memory-body-");
  const maxBodyBytes = 512;
  const manager = new MemoryManager({ rootPath: root, maxBodyBytes });
  await manager.initialize();

  const oversized = Array.from({ length: 200 }, (_, i) => `line ${i} of an oversized body`).join("\n");
  assert.ok(bytes(oversized) > maxBodyBytes * 2, "fixture is well past the cap");

  const clamped = await manager.writeMemory("oversized-note", "reference", "Oversized body", oversized);
  assert.equal(clamped.truncated, true, "writeMemory reports the clamp to the caller");
  assert.ok(clamped.filename.endsWith(".md"), "writeMemory still returns the .md filename");

  const stored = await readFile(join(root, ".agents/memory", clamped.filename), "utf-8");
  const { body } = parseStored(stored);
  assert.ok(bytes(body) <= maxBodyBytes, `stored body stays within the cap (${bytes(body)} <= ${maxBodyBytes})`);
  assert.match(body, /\[truncated: memory body exceeded the write limit\]/, "the cut is visible inside the file");

  const small = await manager.writeMemory("small-note", "project", "Small body", "A short body.");
  assert.equal(small.truncated, false, "a body inside the cap is not flagged");

  console.log(`✓ body clamp: ${bytes(oversized)} bytes → ${bytes(body)} bytes on disk, flagged, marked`);
}

// ============================================================================
// 2. A description past its cap is clamped before it can own an index line
// ============================================================================
{
  const root = await newRoot("codent-memory-desc-");
  const maxDescriptionChars = 40;
  const manager = new MemoryManager({ rootPath: root, maxDescriptionChars });
  await manager.initialize();

  const longDescription = `prefers tabs over spaces and never wants a reformat ${"x".repeat(200)}`;
  const written = await manager.writeMemory("verbose-note", "user", longDescription, "Body.");
  assert.equal(written.truncated, true, "an oversized description is flagged too");

  const stored = await readFile(join(root, ".agents/memory", written.filename), "utf-8");
  const { fields } = parseStored(stored);
  assert.ok(
    fields.description.length <= maxDescriptionChars,
    `frontmatter description is clamped (${fields.description.length} <= ${maxDescriptionChars})`
  );

  await manager.refreshIndex();
  const index = await readFile(join(root, ".agents/memory/MEMORY.md"), "utf-8");
  assert.ok(!index.includes("x".repeat(60)), "the index line does not carry the untruncated description");

  console.log(`✓ description clamp: ${longDescription.length} chars → ${fields.description.length}`);
}

// ============================================================================
// 3. MEMORY.md names what it hid — on the line cap and on the byte cap
// ============================================================================
{
  const root = await newRoot("codent-memory-index-");
  const manager = new MemoryManager({ rootPath: root, maxIndexLines: 3 });
  await manager.initialize();

  for (let i = 0; i < 6; i++) {
    await manager.writeMemory(`note-${i}`, "reference", `Note ${i}`, "Body.");
  }
  await manager.refreshIndex();

  const lineCapped = await readFile(join(root, ".agents/memory/MEMORY.md"), "utf-8");
  const lineCappedLines = lineCapped.trimEnd().split("\n");
  assert.equal(lineCappedLines.length, 3, "the index respects the line cap, marker line included");
  assert.match(
    lineCappedLines[2],
    /\+4 more \(memory_list shows the rest\)/,
    "the line cut names the 4 hidden entries"
  );

  console.log("✓ index line cap: 6 entries → 2 lines + `+4 more` marker");
}

{
  const root = await newRoot("codent-memory-index-bytes-");
  const maxIndexBytes = 400;
  const manager = new MemoryManager({ rootPath: root, maxIndexBytes, maxIndexLines: 100 });
  await manager.initialize();

  for (let i = 0; i < 8; i++) {
    await manager.writeMemory(`note-${i}`, "reference", `Note ${i} ${"y".repeat(150)}`, "Body.");
  }
  await manager.refreshIndex();

  const index = await readFile(join(root, ".agents/memory/MEMORY.md"), "utf-8");
  assert.ok(bytes(index) <= maxIndexBytes, `the index respects the byte cap (${bytes(index)} <= ${maxIndexBytes})`);
  assert.match(index, /\+(\d+) more \(memory_list shows the rest\)/, "the byte cut names the hidden entries too");

  console.log(`✓ index byte cap: ${bytes(index)} bytes with a marker that names the hidden entries`);
}

// ============================================================================
// 4. The selection manifest is byte-bounded, ordered by importance, self-describing
// ============================================================================
{
  const root = await newRoot("codent-memory-manifest-");
  const manager = new MemoryManager({ rootPath: root });
  await manager.initialize();

  const filler = "z".repeat(180);
  // 11 low-weight notes sorted BEFORE the critical one alphabetically, so a cut that kept insertion or
  // alphabetical order would drop exactly the memory that matters.
  for (let i = 0; i < 11; i++) {
    await manager.writeMemory(`aaa-note-${String(i).padStart(2, "0")}`, "reference", `Tabs note ${i} ${filler}`, "B.", {
      importance: 0.05,
    });
  }
  await manager.writeMemory("zzz-critical", "project", "Tabs decision that must survive the cut", "Body.", {
    importance: 1,
  });

  let captured = "";
  const complete = async (request) => {
    captured = request.prompt;
    return { selected_memories: [] };
  };

  // A tiny budget so the cut has to happen.
  await findRelevantMemories("tabs", manager, complete, new Set(), { maxManifestBytes: 500 });
  assert.ok(captured.length > 0, "the selector prompt was captured");

  const manifest = captured.slice(captured.indexOf("Available memories:\n") + "Available memories:\n".length);
  assert.ok(bytes(manifest) <= 500, `the manifest respects its byte budget (${bytes(manifest)} <= 500)`);
  assert.match(manifest, /more not shown \(memory_list shows the rest\)/, "the manifest says what it hid");
  assert.match(manifest, /zzz-critical\.md/, "the highest-importance memory survives the cut");
  assert.ok(manifest.split("\n")[0].includes("zzz-critical.md"), "importance orders the manifest, not insertion order");
  // At 500 bytes only the head fits, so most of the 12 candidates must be reported as hidden — a cut
  // that quietly dropped them is exactly the failure this budget exists to make impossible.
  const omitted = Number((/\+(\d+) more not shown/.exec(manifest) ?? [])[1]);
  assert.ok(omitted >= 9, `the tail is reported, not silently dropped (omitted ${omitted} of 12)`);
  assert.ok(manifest.split("\n").length <= 4, "only the head of the manifest fits the budget");

  // Same store, default budget: still bounded, so a large store cannot be paid for on every turn.
  captured = "";
  await findRelevantMemories("tabs", manager, complete, new Set());
  const defaultManifest = captured.slice(captured.indexOf("Available memories:\n") + "Available memories:\n".length);
  assert.ok(
    bytes(defaultManifest) <= 8 * 1024,
    `the default manifest budget holds (${bytes(defaultManifest)} <= 8192)`
  );
  for (let i = 11; i < 60; i++) {
    await manager.writeMemory(`lower-note-${i}`, "reference", `Tabs note ${i} ${filler}`, "B.", { importance: 0.01 });
  }
  captured = "";
  await findRelevantMemories("tabs", manager, complete, new Set());
  const bigManifest = captured.slice(captured.indexOf("Available memories:\n") + "Available memories:\n".length);
  assert.ok(bytes(bigManifest) <= 8 * 1024, `a 60-entry store still fits the default budget (${bytes(bigManifest)})`);
  assert.match(bigManifest, /more not shown/, "and it still reports the cut");

  console.log(
    `✓ selection manifest: bounded at 500 bytes (custom) / ${bytes(bigManifest)} of 8192 (default), importance-ordered`
  );
}

// ============================================================================
// 5. `memory_write` tells the model when the boundary cut its text
// ============================================================================
{
  const root = await newRoot("codent-memory-tool-");
  const maxBodyBytes = 256;
  const manager = new MemoryManager({ rootPath: root, maxBodyBytes });
  await manager.initialize();

  const tools = [];
  const extension = createMemoryExtension({ memoryManager: manager, selection: new MemoryService() });
  await extension.activate({
    id: extension.id,
    agentId: "agent-1",
    sessionId: "ses_1",
    z,
    getMessages: () => [],
    events: { observe: () => () => {} },
    llm: { complete: async () => ({ data: { selected_memories: [] } }) },
    logger: { info() {}, warn() {}, error() {}, log() {} },
    registerTool: (def) => tools.push(def),
    registerCommand: () => {},
    registerInterceptor: () => () => {},
    registerContextProvider: () => () => {},
  });

  const writeTool = tools.find((tool) => tool.name === "memory_write");
  assert.ok(writeTool, "memory_write is registered");

  const oversized = Array.from({ length: 40 }, (_, i) => `line ${i} of an oversized body`).join("\n");
  const clamped = await writeTool.execute(
    { name: "tool-huge-note", type: "reference", description: "Huge body", body: oversized },
    { toolCallId: "t1" }
  );
  assert.equal(clamped.ok, true, "a clamped write still succeeds");
  assert.equal(clamped.truncated, true, "the tool result carries the clamp flag");
  assert.match(
    writeTool.toModelOutput({ output: clamped }),
    /clamped to the write limit/,
    "the model is told the stored text is shorter than what it sent"
  );

  const plain = await writeTool.execute(
    { name: "tool-small-note", type: "project", description: "Small body", body: "A short body." },
    { toolCallId: "t2" }
  );
  assert.equal(plain.truncated, false, "a write inside the cap is not flagged");
  assert.equal(
    writeTool.toModelOutput({ output: plain }),
    `Memory saved to ${plain.filename}.`,
    "an unclamped write keeps the short message"
  );

  console.log("✓ memory_write: clamp reported in the result and in the model-facing text");
}

// ============================================================================
// 6. Prompt-injection budgets are measured AFTER XML escaping
// ============================================================================
// `&` expands to `&amp;` (5 bytes) and `<` to `&lt;` (4), so budgeting the raw body let a tiny
// body inject 4-5x the per-file/session limit. Both caps now bound the final rendered text and the
// cut never splits an entity.
{
  const root = await newRoot("codent-memory-xml-budget-");
  const manager = new MemoryManager({ rootPath: root });
  await manager.initialize();

  await manager.writeMemory("amp-note", "reference", "amp note query", "&".repeat(1200));
  await manager.writeMemory("lt-note", "reference", "markup note query", "<".repeat(1200));
  await manager.writeMemory("mix-a", "reference", "mix note a", "&<".repeat(300));
  await manager.writeMemory("mix-b", "reference", "mix note b", "&<".repeat(300));

  // Per-file cap measured on the final escaped `<memory>` block (envelope included) and no split entity.
  const perFile = await findRelevantMemories("amp", manager, null, new Set(), {
    maxBytesPerFile: 300,
    maxSessionBytes: 10_000,
  });
  assert.equal(perFile.length, 1, "the amp-note is selected");
  const perFileRendered = formatRelevantMemories(perFile);
  const perFileBlock = /<memory[\s\S]*?<\/memory>/.exec(perFileRendered)?.[0] ?? "";
  assert.ok(perFileBlock, "the rendered memory block exists");
  assert.ok(bytes(perFileBlock) <= 300, `per-file budget bounds the escaped block (${bytes(perFileBlock)} <= 300)`);
  assert.ok(perFileBlock.includes("&amp;"), "the body was XML-escaped before budgeting");
  assert.match(perFileBlock, /\[truncated: exceeded byte limit\]/, "the byte cut is reported");
  assert.doesNotMatch(perFileRendered, /&(?!amp;|lt;|gt;|quot;|apos;)/, "no entity is cut in half");

  const ltFile = await findRelevantMemories("markup", manager, null, new Set(), {
    maxBytesPerFile: 300,
    maxSessionBytes: 10_000,
  });
  const ltRendered = formatRelevantMemories(ltFile);
  assert.ok(
    bytes(/<memory[\s\S]*?<\/memory>/.exec(ltRendered)?.[0] ?? "") <= 300,
    "`<`-heavy content also stays inside the per-file cap after escaping"
  );
  assert.ok(ltRendered.includes("&lt;"), "`<` is escaped to &lt;");
  assert.doesNotMatch(ltRendered, /&lt?\b(?![;])|&(?!amp;|lt;|gt;|quot;|apos;)/, "&lt; entities are whole");

  // Session cap measured on the actual injected `<relevant_memories>` section (envelope + blocks).
  const sessionCapped = await findRelevantMemories("mix", manager, null, new Set(), {
    maxBytesPerFile: 400,
    maxSessionBytes: 650,
  });
  assert.equal(sessionCapped.length, 1, "only one escaped block fits the session budget");
  const sessionRendered = formatRelevantMemories(sessionCapped);
  assert.ok(
    bytes(sessionRendered) <= 650,
    `session budget bounds the final injected bytes (${bytes(sessionRendered)} <= 650)`
  );
  assert.ok(sessionRendered.includes("&amp;&lt;"), "escaped content is what was counted");

  const sessionRoomy = await findRelevantMemories("mix", manager, null, new Set(), {
    maxBytesPerFile: 400,
    maxSessionBytes: 5_000,
  });
  assert.equal(sessionRoomy.length, 2, "with enough budget both memories are injected");
  assert.ok(bytes(formatRelevantMemories(sessionRoomy)) <= 5_000);
}

console.log("\nMemory boundaries validated.");
for (const root of roots) {
  await rm(root, TEMP_RM_OPTIONS);
}
