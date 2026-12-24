/**
 * ExtensionLoader — discover extension modules in filesystem directories and import them.
 *
 * In-process registration is not loader work: `config.extensions` factories are handed to the
 * runner directly (the factory paths that used to live here were removed).
 */

import { getEnv, type ResolvedCoreEnv } from "../../env";
import { toError } from "../../utils/errors.js";
import { pathToFileUrl } from "../../utils/file-url.js";

import { isExtensionModuleFile, resolveExtensionDir } from "./paths.js";

import type { ExtensionAPI, ExtensionFactory } from "./types.js";

export interface ExtensionLoadResult {
  loaded: ExtensionAPI[];
  errors: Error[];
}

export interface DiscoveredExtensionFile {
  id: string;
  absPath: string;
}

/**
 * Fill the optional identity defaults. Mutates when the object is extensible (preserving class
 * prototypes/private-field access — spreading a class instance would drop prototype methods);
 * frozen namespace objects fall back to a copy, which is the shape ES module exports arrive in.
 */
export function normalizeExtensionApi(api: ExtensionAPI, fallbackId: string): ExtensionAPI {
  if (!api || typeof api !== "object") {
    throw new Error(`Extension "${fallbackId || "unknown"}" factory must return an ExtensionAPI object`);
  }
  if (Object.isExtensible(api)) {
    try {
      if (!api.id) api.id = fallbackId;
      if (!api.name) api.name = fallbackId;
      if (!api.version) api.version = "0.0.0";
      if (!api.description) api.description = "";
      return api;
    } catch {
      // Exotic object rejected assignment — fall through to a copy.
    }
  }
  // Non-extensible object: copy property descriptors onto an object with the same prototype so
  // class prototype methods/getters survive (a plain spread drops prototype methods), then fill
  // missing identity defaults on the copy. A frozen own falsy property stays as-is.
  const copy = Object.create(Object.getPrototypeOf(api) as object | null) as ExtensionAPI;
  Object.defineProperties(copy, Object.getOwnPropertyDescriptors(api));
  const fill = <K extends "id" | "name" | "version" | "description">(key: K, fallback: ExtensionAPI[K]): void => {
    if (copy[key]) return;
    const descriptor = Object.getOwnPropertyDescriptor(copy, key);
    if (descriptor && descriptor.writable === false) return;
    copy[key] = fallback;
  };
  fill("id", fallbackId);
  fill("name", fallbackId);
  fill("version", "0.0.0");
  fill("description", "");
  return copy;
}

/**
 * Normalize a module's default export into an {@link ExtensionAPI}.
 * Supports ExtensionAPI objects, ExtensionFactory, or `activate(ctx)` functions.
 */
export async function normalizeExtensionExport(moduleExport: unknown, fallbackId: string): Promise<ExtensionAPI> {
  const raw =
    moduleExport && typeof moduleExport === "object" && "default" in moduleExport
      ? (moduleExport as { default: unknown }).default
      : moduleExport;

  if (raw && typeof raw === "object" && typeof (raw as ExtensionFactory).create === "function") {
    return normalizeExtensionApi(await (raw as ExtensionFactory).create(), fallbackId);
  }

  if (raw && typeof raw === "object" && typeof (raw as ExtensionAPI).activate === "function") {
    return normalizeExtensionApi(raw as ExtensionAPI, fallbackId);
  }

  if (typeof raw === "function") {
    const activateFn = raw as (ctx: unknown) => unknown;
    return {
      id: fallbackId,
      name: fallbackId,
      version: "0.0.0",
      description: "",
      activate: async (ctx) => {
        await activateFn(ctx);
      },
    };
  }

  throw new Error(
    `Extension "${fallbackId}" default export must be an ExtensionAPI, ExtensionFactory, or activate function`
  );
}

export class ExtensionLoader {
  /** Owning runtime's env, so discovery reads the runtime root. Ambient when omitted. */
  constructor(private readonly env?: ResolvedCoreEnv) {}

  /**
   * List loadable extension files under the given directories (in order).
   * Missing or inaccessible directories (e.g. home path outside CoreEnv workspace) are skipped.
   */
  async discoverFiles(dirs: string[]): Promise<{ files: DiscoveredExtensionFile[]; errors: Error[] }> {
    const env = this.env ?? getEnv();
    const files: DiscoveredExtensionFile[] = [];
    const errors: Error[] = [];
    const seenIds = new Set<string>();

    for (const dir of dirs) {
      const absDir = resolveExtensionDir(dir, this.env);
      try {
        const exists = await env.fs.exists(absDir);
        if (!exists) continue;

        const stat = await env.fs.stat(absDir);
        if (!stat.isDirectory) continue;

        const entries = await env.fs.readdir(absDir);
        // `readdir` order is not guaranteed (and differs across filesystems). The registration
        // sequence becomes the dispatch tie-break for interceptors / transformers / sections, so an
        // unsorted walk made the effective extension order machine-dependent.
        for (const entry of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
          if (entry.type !== "file" || !isExtensionModuleFile(entry.name)) continue;

          const id = env.path.basename(entry.name, env.path.extname(entry.name));
          if (seenIds.has(id)) {
            // Later dirs override earlier discovery for the same id
            const idx = files.findIndex((f) => f.id === id);
            if (idx >= 0) files.splice(idx, 1);
          }
          seenIds.add(id);
          files.push({ id, absPath: env.path.join(absDir, entry.name) });
        }
      } catch (err) {
        const error = toError(err);
        errors.push(new Error(`Skip extension dir "${absDir}": ${error.message}`));
      }
    }

    return { files, errors };
  }

  /**
   * Dynamically import discovered files and normalize exports to {@link ExtensionAPI}.
   */
  async loadFromDirectories(dirs: string[]): Promise<ExtensionLoadResult> {
    const { files, errors: discoverErrors } = await this.discoverFiles(dirs);
    const loaded: ExtensionAPI[] = [];
    const errors = [...discoverErrors];

    for (const file of files) {
      try {
        const href = pathToFileUrl(file.absPath);
        const mod = await import(/* @vite-ignore */ href);
        const api = await normalizeExtensionExport(mod, file.id);
        loaded.push(api);
      } catch (err) {
        const error = toError(err);
        const hint = file.absPath.toLowerCase().endsWith(".ts")
          ? " (TypeScript extensions require a TS loader such as tsx: node --import tsx …)"
          : "";
        errors.push(new Error(`Failed to load extension "${file.id}" from ${file.absPath}: ${error.message}${hint}`));
      }
    }

    return { loaded, errors };
  }
}
