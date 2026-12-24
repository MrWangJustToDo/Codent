/**
 * MemoryManager - Manages persistent cross-session memory files.
 *
 * Stores memories as markdown files with YAML frontmatter in `.agents/memory/`.
 * Auto-generates a `MEMORY.md` index that is injected per-turn as the
 * `<memory_index>` section by the built-in Memory extension.
 *
 * Uses this.env.fs for all I/O.
 *
 * @example
 * ```typescript
 * const manager = new MemoryManager({ rootPath: "/project" });
 * await manager.initialize();
 *
 * await manager.writeMemory("user-prefers-tabs", "user", "Prefers tabs", "Details...");
 * const index = manager.getIndexContent();
 * ```
 */

import { parse as parseYaml } from "yaml";

import { getEnv, type ResolvedCoreEnv } from "../../env";
import { writeFileAtomic } from "../../utils/atomic-write.js";
import { truncateToUtf8Bytes } from "../../utils/bytes.js";
import { compareCodeUnits } from "../../utils/code-unit-order.js";
import { splitFrontmatter } from "../../utils/frontmatter.js";
import { slugifyName } from "../../utils/slug.js";
import { truncateText } from "../../utils/text-truncation.js";

import { isExpiredMemory } from "./memory-expiry.js";
import {
  DEFAULT_CONSOLIDATE_THRESHOLD,
  DEFAULT_MAX_INDEX_BYTES,
  DEFAULT_MAX_INDEX_LINES,
  DEFAULT_MAX_MEMORY_BODY_BYTES,
  DEFAULT_MAX_MEMORY_DESCRIPTION_CHARS,
  DEFAULT_MEMORY_DIR,
  MEMORY_INDEX_FILENAME,
  memoryMetadataSchema,
} from "./types.js";

import type { Memory, MemoryManagerConfig, MemoryMetadata, MemoryType } from "./types.js";

// ============================================================================
// Helpers
// ============================================================================

/** Extra write options for {@link MemoryManager.writeMemory}. */
export interface WriteMemoryOptions {
  /** Relevance weight (0–1) used to prioritize during retrieval/eviction. */
  importance?: number;
  /** ISO timestamp after which this memory should no longer be surfaced. */
  expiresAt?: string;
}

/** What {@link MemoryManager.writeMemory} persisted, and whether a boundary clamped it. */
export interface WriteMemoryResult {
  filename: string;
  /** True when the body or the description exceeded its cap and was truncated before the write. */
  truncated: boolean;
}

/** Quote a YAML scalar value to prevent injection from colons, newlines, etc. */
function yamlQuote(value: string): string {
  if (/[\n\r:#"'{}[\],&*!|>%@`]/.test(value) || value.startsWith(" ") || value.endsWith(" ")) {
    return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
  }
  return value;
}

// ============================================================================
// MemoryManager Class
// ============================================================================

export class MemoryManager {
  private rootPath: string;
  private memoryDir: string;
  private memoryPath: string;
  private indexPath: string;
  private consolidateThreshold: number;
  private maxIndexLines: number;
  private maxIndexBytes: number;
  private maxBodyBytes: number;
  private maxDescriptionChars: number;

  /** Cached index content for synchronous access in buildSystemPrompt() */
  private cachedIndex: string = "";

  /** Debounce timeout for index refresh */
  private refreshTimeout?: ReturnType<typeof setTimeout>;
  /** The debounced refresh currently running (so teardown can await it, not only the timer). */
  private refreshInFlight?: Promise<void>;
  /** Terminal teardown marker: a late write must not re-arm the refresh timer after dispose. */
  private disposed = false;

  /** Workspace env for memory I/O (runtime-provided; ambient by default). */
  private readonly env: ResolvedCoreEnv;

  constructor(config: MemoryManagerConfig) {
    this.env = config.env ?? getEnv();
    this.rootPath = config.rootPath;
    this.memoryDir = config.memoryDir ?? DEFAULT_MEMORY_DIR;
    // placeholder
    this.memoryPath = this.memoryDir;
    this.indexPath = MEMORY_INDEX_FILENAME;
    this.consolidateThreshold = config.consolidateThreshold ?? DEFAULT_CONSOLIDATE_THRESHOLD;
    this.maxIndexLines = config.maxIndexLines ?? DEFAULT_MAX_INDEX_LINES;
    this.maxIndexBytes = config.maxIndexBytes ?? DEFAULT_MAX_INDEX_BYTES;
    this.maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_MEMORY_BODY_BYTES;
    this.maxDescriptionChars = config.maxDescriptionChars ?? DEFAULT_MAX_MEMORY_DESCRIPTION_CHARS;
  }

  /** The owning runtime's env (for callers that need to thread it onward). */
  getEnv(): ResolvedCoreEnv {
    return this.env;
  }

  /**
   * Ensure the memory directory exists and load the initial index.
   * Awaits the first index refresh so `getIndexContent()` is usable immediately after.
   */
  async initialize(): Promise<void> {
    const { path } = this.env;
    this.memoryPath = path.join(this.rootPath, this.memoryDir);
    this.indexPath = path.join(this.memoryPath, MEMORY_INDEX_FILENAME);
    const exists = await this.env.fs.exists(this.memoryPath);
    if (!exists) {
      await this.env.fs.mkdir(this.memoryPath);
    }

    await this.refreshIndex();
  }

  // ============================================================================
  // Read Operations
  // ============================================================================

  /**
   * Get the cached MEMORY.md index content (synchronous).
   * This is what gets injected per-turn as the `<memory_index>` section by the
   * built-in Memory extension's `registerContextProvider`.
   */
  getIndexContent(): string {
    return this.cachedIndex;
  }

  /**
   * Read the full content of a specific memory file.
   */
  async readMemory(filename: string): Promise<string | null> {
    const filePath = this.env.path.join(this.memoryPath, filename);
    try {
      const exists = await this.env.fs.exists(filePath);
      if (!exists) return null;
      return await this.env.fs.readFile(filePath);
    } catch {
      return null;
    }
  }

  /**
   * List all memory files with parsed metadata.
   */
  async listMemories(): Promise<Memory[]> {
    const result: Memory[] = [];

    try {
      const entries = await this.env.fs.readdir(this.memoryPath);
      const mdFiles = entries
        .filter((e) => e.type === "file" && e.name.endsWith(".md") && e.name !== MEMORY_INDEX_FILENAME)
        .sort((a, b) => compareCodeUnits(a.name, b.name));

      for (const entry of mdFiles) {
        try {
          const filePath = this.env.path.join(this.memoryPath, entry.name);
          const content = await this.env.fs.readFile(filePath);
          const { metadata, body } = this.parseFrontmatter(content);

          result.push({
            name: metadata?.name ?? entry.name.replace(/\.md$/, ""),
            type: metadata?.type ?? "user",
            description: metadata?.description ?? body.split("\n")[0]?.slice(0, 80) ?? "",
            body,
            filename: entry.name,
            createdAt: metadata?.createdAt,
            updatedAt: metadata?.updatedAt,
            importance: metadata?.importance,
            expiresAt: metadata?.expiresAt,
          });
        } catch {
          // Failed to parse memory file — skip
        }
      }

      return result;
    } catch {
      return [];
    }
  }

  /**
   * Get the count of memory files (excluding MEMORY.md).
   */
  async getMemoryCount(): Promise<number> {
    try {
      const entries = await this.env.fs.readdir(this.memoryPath);
      return entries.filter((e) => e.type === "file" && e.name.endsWith(".md") && e.name !== MEMORY_INDEX_FILENAME)
        .length;
    } catch {
      return 0;
    }
  }

  /**
   * Get the consolidation threshold.
   */
  getConsolidateThreshold(): number {
    return this.consolidateThreshold;
  }

  // ============================================================================
  // Write Operations
  // ============================================================================

  /**
   * Write a memory file with YAML frontmatter, then rebuild the index.
   *
   * Both variable-length fields are clamped HERE, at the boundary: the body to {@link maxBodyBytes}
   * (line boundary, with a marker the reader can see) and the description to
   * {@link maxDescriptionChars}. The caps cannot live on the read side alone — by then the bytes are
   * already on disk, and an oversized body or description silently pushed every other memory out of
   * the index.
   */
  async writeMemory(
    name: string,
    type: MemoryType,
    description: string,
    body: string,
    options: WriteMemoryOptions = {}
  ): Promise<WriteMemoryResult> {
    const slug = slugifyName(name, { unicode: true, fallbackPrefix: "memory" });
    const filename = `${slug}.md`;
    const filePath = this.env.path.join(this.memoryPath, filename);

    const { description: safeDescription, body: safeBody } = this.clampFields(description, body);
    const truncated = safeDescription !== description || safeBody !== body;

    const now = new Date().toISOString();

    // Check if file already exists to preserve createdAt
    let createdAt = now;
    let existingImportance: number | undefined;
    let existingExpiresAt: string | undefined;
    try {
      const existing = await this.env.fs.exists(filePath);
      if (existing) {
        const existingContent = await this.env.fs.readFile(filePath);
        const { metadata } = this.parseFrontmatter(existingContent);
        if (metadata?.createdAt) {
          createdAt = metadata.createdAt;
        }
        existingImportance = metadata?.importance;
        existingExpiresAt = metadata?.expiresAt;
      }
    } catch {
      // New file
    }

    // Prefer explicit option, else preserve existing value on update.
    const importance = options.importance !== undefined ? options.importance : existingImportance;
    const expiresAt = options.expiresAt !== undefined ? options.expiresAt : existingExpiresAt;

    const lines = [
      "---",
      `name: ${yamlQuote(name)}`,
      `type: ${type}`,
      `description: ${yamlQuote(safeDescription)}`,
      `createdAt: "${createdAt}"`,
      `updatedAt: "${now}"`,
    ];
    if (importance !== undefined) {
      lines.push(`importance: ${importance}`);
    }
    if (expiresAt) {
      lines.push(`expiresAt: "${expiresAt}"`);
    }
    lines.push("---", "", safeBody, "");

    const content = lines.join("\n");

    await writeFileAtomic(this.env.fs, filePath, content);

    this.scheduleRefreshIndex();
    return { filename, truncated };
  }

  /**
   * Clamp the two fields whose length is unbounded by construction.
   *
   * The body notice lives INSIDE the file, so a reader (or a human opening the markdown) can tell the
   * tail was never stored instead of assuming the memory simply ends there.
   */
  private clampFields(description: string, body: string): { description: string; body: string } {
    const byteLength = (value: string) => this.env.byteLength(value, "utf-8");
    const notice = "\n\n[truncated: memory body exceeded the write limit]";
    const clampedBody =
      byteLength(body) > this.maxBodyBytes
        ? truncateToUtf8Bytes(body, Math.max(0, this.maxBodyBytes - byteLength(notice)), {
            lineBoundary: true,
            byteLength,
          }).text + notice
        : body;
    return {
      description: truncateText(description, this.maxDescriptionChars),
      body: clampedBody,
    };
  }

  /**
   * Delete a memory file, then rebuild the index.
   */
  async deleteMemory(filename: string): Promise<void> {
    const filePath = this.env.path.join(this.memoryPath, filename);
    try {
      await this.env.fs.remove(filePath);
    } catch {
      // Failed to delete memory
    }
    this.scheduleRefreshIndex();
  }

  /**
   * Delete all memory files (used during consolidation before rewriting).
   */
  async deleteAllMemories(): Promise<void> {
    try {
      const entries = await this.env.fs.readdir(this.memoryPath);
      for (const entry of entries) {
        if (entry.type === "file" && entry.name.endsWith(".md") && entry.name !== MEMORY_INDEX_FILENAME) {
          const filePath = this.env.path.join(this.memoryPath, entry.name);
          await this.env.fs.remove(filePath);
        }
      }
    } catch {
      // Failed to delete all memory files
    }
  }

  // ============================================================================
  // Index Management
  // ============================================================================

  /** Cancel the pending debounced index refresh. Terminal: later writes no longer schedule. Safe to call more than once. */
  dispose(): void {
    this.disposed = true;
    if (this.refreshTimeout) {
      clearTimeout(this.refreshTimeout);
      this.refreshTimeout = undefined;
    }
  }

  /**
   * Flush a pending debounced index refresh, if one is queued. A no-op otherwise.
   *
   * {@link dispose} CANCELS the timer, so a write made in the debounce window never reached
   * MEMORY.md when teardown simply disposed the manager. The async teardown awaits this first —
   * while it is still safe to await — and only then disposes.
   */
  async flushPendingIndex(): Promise<void> {
    // A fired debounce clears `refreshTimeout` BEFORE it awaits, so checking only the timer missed
    // the very window this method exists for; `refreshInFlight` covers it.
    if (!this.refreshTimeout && !this.refreshInFlight) return;
    await this.flushIndex();
  }

  /**
   * Immediately refresh the index, cancelling any pending debounced refresh.
   * Use after batch operations (extraction, consolidation) to ensure
   * `getIndexContent()` reflects the latest state before reading.
   */
  async flushIndex(): Promise<void> {
    if (this.disposed) return;
    if (this.refreshTimeout) {
      clearTimeout(this.refreshTimeout);
      this.refreshTimeout = undefined;
    }
    // Join a refresh the timer already started instead of writing the same index twice.
    if (this.refreshInFlight) return this.refreshInFlight;
    await this.runRefresh();
  }

  /** Run one index refresh, tracking it so `flushPendingIndex` can await an in-flight one. */
  private async runRefresh(): Promise<void> {
    const pending = this.refreshIndex();
    this.refreshInFlight = pending;
    try {
      await pending;
    } finally {
      if (this.refreshInFlight === pending) this.refreshInFlight = undefined;
    }
  }

  /**
   * Schedule an index refresh with debounce (100ms).
   * When multiple writes/deletes happen in rapid succession (e.g., during
   * consolidation), only the final refresh actually runs, avoiding N+1
   * redundant `listMemories()` calls and file writes.
   */
  private scheduleRefreshIndex(): void {
    if (this.disposed) return;
    if (this.refreshTimeout) {
      clearTimeout(this.refreshTimeout);
    }
    this.refreshTimeout = setTimeout(() => {
      this.refreshTimeout = undefined;
      if (this.disposed) return;
      this.runRefresh().catch(() => {
        // Failed to refresh index
      });
    }, 100);
    (this.refreshTimeout as { unref?: () => void }).unref?.();
  }

  /**
   * Rebuild the MEMORY.md index from all memory files, then update the cache.
   */
  async refreshIndex(): Promise<void> {
    if (this.disposed) return;
    const memories = (await this.listMemories()).filter((m) => !isExpiredMemory(m));
    if (this.disposed) return;
    this.cachedIndex = this.buildIndex(memories.map((mem) => `- [${mem.name}](${mem.filename}) — ${mem.description}`));

    // Write the index file atomically: two roots over one workspace may refresh concurrently, and
    // a reader must never observe a half-written `MEMORY.md` (it is injected into the prompt).
    try {
      await writeFileAtomic(this.env.fs, this.indexPath, this.cachedIndex);
    } catch {
      // Failed to write MEMORY.md index
    }
  }

  /**
   * Fit the index into the line and byte budgets WITHOUT hiding that it was cut.
   *
   * The index is the only view a model gets by default (`memory_list` is lazy), so a silent cut is the
   * worst outcome: the memory stays on disk and becomes unreachable. Both caps therefore go through
   * one marker line naming how many entries are missing.
   *
   * Whole lines only — a half-line would leave a broken `[name](file.md)` link that a model cannot
   * resolve. That is also why the byte cap is applied by dropping entries rather than by slicing the
   * rendered text (which is what it used to do, on a byte budget with a character slice).
   */
  private buildIndex(all: string[]): string {
    const byteLength = (value: string) => this.env.byteLength(value, "utf-8");
    // Reserve one line for the marker when the LINE cap is what truncates.
    let keep = all.length > this.maxIndexLines ? Math.max(0, this.maxIndexLines - 1) : all.length;
    let omitted = all.length - keep;

    const render = (): string => {
      const lines = all.slice(0, keep);
      if (omitted > 0) lines.push(`- … +${omitted} more (memory_list shows the rest)`);
      return lines.length > 0 ? lines.join("\n") + "\n" : "";
    };

    let content = render();
    while (keep > 0 && byteLength(content) > this.maxIndexBytes) {
      keep -= 1;
      omitted += 1;
      content = render();
    }
    return content;
  }

  // ============================================================================
  // Frontmatter Parsing
  // ============================================================================

  /**
   * Parse YAML frontmatter from memory file content.
   * Reuses the same pattern as SkillLoader.parseFrontmatter().
   */
  private parseFrontmatter(text: string): { metadata: MemoryMetadata | null; body: string } {
    const split = splitFrontmatter(text);
    if (!split) {
      return { metadata: null, body: text.trim() };
    }

    try {
      const parsed = parseYaml(split.yaml);
      const validated = memoryMetadataSchema.safeParse(parsed);

      if (!validated.success) {
        return { metadata: null, body: text.trim() };
      }

      return { metadata: validated.data, body: split.body };
    } catch {
      return { metadata: null, body: text.trim() };
    }
  }
}
