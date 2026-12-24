/**
 * Extract generated media artifacts from completed tool calls.
 *
 * The preview banner is a pure projection of the UI message chain: a tool that generated files
 * returns them under `output.files` (for example `generate_image`'s `{ path, mimeType, width, height,
 * bytes }` rows). Only declared file objects are treated as artifacts — a filesystem-search tool's
 * `files: string[]` or a read result's top-level `path` must not turn the banner into a workspace
 * file listing.
 */

import { BUILTIN_TOOL_NAMES, toPosixPath } from "@codent/core";

import type { UIMessage } from "@tanstack/ai";

export type PreviewArtifactKind = "image" | "video" | "audio" | "document" | "file";

export interface PreviewArtifact {
  path: string;
  kind: PreviewArtifactKind;
  mimeType?: string;
  width?: number;
  height?: number;
  bytes?: number;
}

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff", "avif"]);
const VIDEO_EXTENSIONS = new Set(["mp4", "webm", "mov", "m4v", "mkv", "avi"]);
const AUDIO_EXTENSIONS = new Set(["mp3", "wav", "ogg", "m4a", "flac", "aac", "opus"]);
const DOCUMENT_EXTENSIONS = new Set(["pdf"]);

/** Built-ins whose output may echo a workspace path without having generated a preview artifact. */
const PATH_ECHO_TOOLS = new Set<string>(
  Object.values(BUILTIN_TOOL_NAMES).filter((name) => name !== BUILTIN_TOOL_NAMES.generateImage)
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extensionOf(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
}

function normalizeMimeType(raw: string | undefined): string | undefined {
  const value = raw?.split(";")[0]?.trim().toLowerCase();
  return value || undefined;
}

function classify(path: string, mimeType?: string): PreviewArtifactKind {
  if (mimeType) {
    if (mimeType === "image/svg+xml") return "file";
    if (mimeType.startsWith("image/")) return "image";
    if (mimeType.startsWith("video/")) return "video";
    if (mimeType.startsWith("audio/")) return "audio";
    if (mimeType === "application/pdf") return "document";
    // A concrete non-media MIME wins over a misleading extension (e.g. text/plain named .png).
    return "file";
  }
  const extension = extensionOf(path);
  if (IMAGE_EXTENSIONS.has(extension)) return "image";
  if (VIDEO_EXTENSIONS.has(extension)) return "video";
  if (AUDIO_EXTENSIONS.has(extension)) return "audio";
  if (DOCUMENT_EXTENSIONS.has(extension)) return "document";
  return "file";
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function readString(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function normalizeArtifactPath(raw: string | undefined): string | undefined {
  if (!raw || /[\p{Cc}]/u.test(raw)) return undefined;
  if (raw.startsWith("data:") || raw.includes("://")) return undefined;
  let normalized = toPosixPath(raw);
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return undefined;
  if (normalized.split("/").some((segment) => !segment || segment === "." || segment === "..")) return undefined;
  return normalized;
}

function artifactFromObject(candidate: unknown): PreviewArtifact | null {
  if (!isRecord(candidate)) return null;
  const path = normalizeArtifactPath(readString(candidate, "path", "file", "filePath", "outputPath"));
  if (!path) return null;
  const mimeType = normalizeMimeType(readString(candidate, "mimeType", "mediaType", "contentType"));
  const kind = classify(path, mimeType);
  const width = positiveNumber(candidate.width);
  const height = positiveNumber(candidate.height);
  const bytes = nonNegativeNumber(candidate.bytes ?? candidate.size);
  return {
    path,
    kind,
    ...(mimeType ? { mimeType } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(bytes !== undefined ? { bytes } : {}),
  };
}

function artifactFromSinglePath(output: Record<string, unknown>, toolName: string | undefined): PreviewArtifact | null {
  if (toolName && PATH_ECHO_TOOLS.has(toolName)) return null;
  const path = normalizeArtifactPath(readString(output, "path", "file", "filePath", "outputPath"));
  if (!path) return null;
  const mimeType = normalizeMimeType(readString(output, "mimeType", "mediaType", "contentType"));
  if (classify(path, mimeType) === "file") return null;
  return artifactFromObject({ ...output, path });
}

function parseToolResultContent(content: unknown): unknown {
  if (typeof content !== "string") return content;
  try {
    return JSON.parse(content) as unknown;
  } catch {
    return undefined;
  }
}

const partCache = new WeakMap<object, { name: string | undefined; artifacts: PreviewArtifact[] }>();

function artifactsFromPart(
  part: {
    type?: string;
    name?: string;
    state?: string;
    output?: unknown;
    content?: unknown;
  },
  resolvedName?: string
): PreviewArtifact[] {
  if (part.type !== "tool-call" && part.type !== "tool-result") return [];
  if (part.state === "input-streaming" || part.state === "awaiting-input") return [];
  const toolName = resolvedName ?? part.name;
  const cached = partCache.get(part);
  if (cached && cached.name === toolName) return cached.artifacts;
  const output = part.output !== undefined ? part.output : parseToolResultContent(part.content);
  const artifacts: PreviewArtifact[] = [];
  if (isRecord(output)) {
    const listValues = Array.isArray(output.files)
      ? output.files
      : Array.isArray(output.artifacts)
        ? output.artifacts
        : undefined;
    if (listValues) {
      for (const candidate of listValues) {
        const artifact = artifactFromObject(candidate);
        if (artifact) artifacts.push(artifact);
      }
    }
    if (artifacts.length === 0) {
      const single = artifactFromSinglePath(output, toolName);
      if (single) artifacts.push(single);
    }
  }
  partCache.set(part, { name: toolName, artifacts });
  return artifacts;
}

function mergeArtifact(previous: PreviewArtifact, next: PreviewArtifact): PreviewArtifact {
  return {
    path: previous.path,
    kind: next.kind === "file" && previous.kind !== "file" ? previous.kind : next.kind,
    mimeType: next.mimeType ?? previous.mimeType,
    width: next.width ?? previous.width,
    height: next.height ?? previous.height,
    bytes: next.bytes ?? previous.bytes,
  };
}

/** Normalize generated-file metadata from the UI message chain, deduplicated by path. */
export function collectPreviewArtifacts(messages: readonly UIMessage[]): PreviewArtifact[] {
  type PreviewPart = {
    type?: string;
    id?: string;
    name?: string;
    toolCallId?: string;
    state?: string;
    output?: unknown;
    content?: unknown;
  };
  const toolNames = new Map<string, string>();
  for (const message of messages) {
    for (const part of message.parts as PreviewPart[]) {
      if (part.type === "tool-call" && part.id && part.name) toolNames.set(part.id, part.name);
    }
  }
  const byPath = new Map<string, PreviewArtifact>();
  for (const message of messages) {
    for (const part of message.parts as PreviewPart[]) {
      const resolvedName = part.type === "tool-result" && part.toolCallId ? toolNames.get(part.toolCallId) : part.name;
      for (const artifact of artifactsFromPart(part, resolvedName)) {
        const previous = byPath.get(artifact.path);
        byPath.set(artifact.path, previous ? mergeArtifact(previous, artifact) : artifact);
      }
    }
  }
  return [...byPath.values()];
}

export function samePreviewArtifacts(a: readonly PreviewArtifact[], b: readonly PreviewArtifact[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.path !== right.path ||
      left.kind !== right.kind ||
      left.mimeType !== right.mimeType ||
      left.width !== right.width ||
      left.height !== right.height ||
      left.bytes !== right.bytes
    ) {
      return false;
    }
  }
  return true;
}
