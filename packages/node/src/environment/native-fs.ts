/**
 * Native Node.js filesystem scoped to a workspace root.
 */

import { FileError } from "@codent/core";
import * as fsSync from "fs";
import * as fs from "fs/promises";
import * as path from "path";

import type { CoreEnvFs } from "@codent/core";

export interface NativeFilesystemHandle {
  readonly rootPath: string;
  readonly filesystem: CoreEnvFs;
  resolvePath(inputPath: string): string;
}

/**
 * Create a filesystem implementation rooted at `rootPath`.
 */
export function createNativeFilesystem(
  rootPath: string,
  options?: { extraReadRoots?: string[]; readOnlyRoots?: string[]; caseInsensitive?: boolean }
): NativeFilesystemHandle {
  const resolvedRoot = path.resolve(rootPath);
  const extraRoots = (options?.extraReadRoots ?? []).map((p) => path.resolve(p));
  /**
   * Extra roots that may be READ but never written.
   *
   * `extraReadRoots` was documented as read-only but is in fact part of the write surface (every
   * operation shares `resolvePath`). A user-level CONFIG root must not be agent-writable: a
   * `~/.codent/hooks.json` the agent can edit is repo-controlled command execution that persists into
   * the next session. Writes still use only the workspace root (plus the pre-existing writable
   * `~/.agents` read root).
   */
  const readOnlyRoots = (options?.readOnlyRoots ?? []).map((p) => path.resolve(p));

  /**
   * Whether the host filesystem compares paths case-insensitively, so the lexical prefix test
   * below folds case.
   *
   * Windows always does, and macOS's default APFS does too. Folding is safe in the permissive
   * direction: it can only make the lexical gate agree with the OS (a case-variant path is the
   * same place there), while the real-path gate — which matches the on-disk case — and the OS
   * itself are what actually decide access, so a genuinely case-sensitive volume merely yields
   * ENOENT for a wrong-case path. Detected from the platform; a case-insensitive mount on a
   * case-sensitive host (or a case-sensitive Windows volume) can be named explicitly.
   */
  const caseInsensitive = options?.caseInsensitive ?? (process.platform === "win32" || process.platform === "darwin");
  const foldCase = (p: string): string => (caseInsensitive ? p.toLowerCase() : p);

  /**
   * Containment in the host's own comparison rules: equal to `root`, or under it followed by a
   * separator. The separator is appended only when the root does not already carry one, so `C:\`
   * is not turned into `C:\\`. Case is folded for the comparison only — the value handed back to
   * the caller (and to the OS) is never rewritten.
   */
  const withinRoot = (candidate: string, root: string): boolean => {
    const c = foldCase(candidate);
    const r = foldCase(root);
    if (c === r) return true;
    return c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
  };

  /**
   * Resolve the real path of `target`, tolerating a target that does not exist yet.
   *
   * `realpathSync` throws on a missing path, but a write target legitimately may not exist (its
   * parent is created just before the write). So walk up to the deepest EXISTING ancestor,
   * realpath that, then re-append the segments we stripped — a genuinely non-existent tail cannot
   * contain anything to follow. The one tail entry that DOES exist yet defeats `realpath` is a
   * dangling symlink: it is a real directory entry whose target is absent, so `realpath` reports
   * ENOENT and a naive reconstruction would hand back the lexical link path, re-opening the escape
   * for a write that creates the target. Detect it with `lstat` and follow the link explicitly.
   *
   * Synchronous on purpose: the host-facing `resolvePath` contract is synchronous (it is handed to
   * `runNativeCommand` for `cwd`), so the real check must not require an await.
   *
   * @param depth symlink-follow depth, capped so a link loop (ELOOP) cannot recurse forever.
   */
  const realpathAllowMissing = (target: string, depth = 0): string => {
    let current = target;
    const missing: string[] = [];
    for (;;) {
      try {
        const real = fsSync.realpathSync(current);
        return missing.length === 0 ? real : path.join(real, ...missing.reverse());
      } catch {
        if (depth < 40) {
          let linkTarget: string | undefined;
          try {
            if (fsSync.lstatSync(current).isSymbolicLink()) {
              linkTarget = fsSync.readlinkSync(current);
            }
          } catch {
            // Not a symlink (or unreadable) — fall through and treat it as a missing segment.
          }
          if (linkTarget !== undefined) {
            const realLink = realpathAllowMissing(path.resolve(path.dirname(current), linkTarget), depth + 1);
            return missing.length === 0 ? realLink : path.join(realLink, ...missing.reverse());
          }
        }
        const parent = path.dirname(current);
        // Reached the filesystem root without finding anything that exists — nothing to resolve.
        if (parent === current) return target;
        missing.push(path.basename(current));
        current = parent;
      }
    }
  };

  // The roots are realpathed too: a workspace root can itself sit under a symlink (macOS
  // `/tmp` -> `/private/tmp`, or any symlinked checkout), so containment must be judged in the
  // real filesystem. Comparing a real path against a lexical (symlinked) root would reject every
  // legitimate access.
  const realRoots = [resolvedRoot, ...extraRoots, ...readOnlyRoots].map((root) => realpathAllowMissing(root));
  const realReadOnlyRoots = readOnlyRoots.map((root) => realpathAllowMissing(root));

  /**
   * Real-path containment gate — the lexical check above is pure string math (`path.resolve`
   * never touches the disk), so an in-root symlink pointing OUTSIDE the workspace passes it while
   * the OS follows the link at access time, for reads AND writes. Resolve the REAL path and
   * require it to stay inside a real root. On success the unchanged lexical path is returned (the
   * OS re-resolves the link anyway); the check is what matters. One `realpath` per resolve is
   * cheap enough.
   */
  const assertRealContained = (resolved: string, inputPath: string): string => {
    const real = realpathAllowMissing(resolved);
    for (const realRoot of realRoots) {
      if (withinRoot(real, realRoot)) {
        return resolved;
      }
    }
    throw new FileError(
      "permission_denied",
      `Path traversal blocked: "${inputPath}" resolves outside workspace root`,
      inputPath
    );
  };

  const resolvePath = (inputPath: string): string => {
    const resolved = path.isAbsolute(inputPath) ? path.resolve(inputPath) : path.resolve(resolvedRoot, inputPath);
    const lexicallyContained =
      withinRoot(resolved, resolvedRoot) ||
      extraRoots.some((extra) => withinRoot(resolved, extra)) ||
      readOnlyRoots.some((extra) => withinRoot(resolved, extra)) ||
      // Atomic writes use realpath targets. Both spellings identify the same authorized roots.
      realRoots.some((root) => withinRoot(resolved, root));
    if (!lexicallyContained) {
      throw new FileError(
        "permission_denied",
        `Path traversal blocked: "${inputPath}" resolves outside workspace root`,
        inputPath
      );
    }
    // Second gate: the lexical check cannot see symlinks — see `assertRealContained`.
    return assertRealContained(resolved, inputPath);
  };

  /**
   * Write gate: the same containment as a read, minus the read-only roots.
   *
   * Writes must never land in a user-level config root the hooks layer reads; otherwise the agent
   * can install command execution that survives the session.
   */
  const resolveWritePath = (inputPath: string): string => {
    const resolved = resolvePath(inputPath);
    const real = realpathAllowMissing(resolved);
    if (realReadOnlyRoots.some((root) => withinRoot(real, root))) {
      throw new FileError("permission_denied", `Write blocked: "${inputPath}" is inside a read-only root`, inputPath);
    }
    return resolved;
  };

  const workspaceOnly = (input: string): string => {
    const lexical = path.resolve(resolvedRoot, input);
    const real = realpathAllowMissing(lexical);
    if (
      !withinRoot(lexical, resolvedRoot) ||
      !withinRoot(real, realRoots[0]!) ||
      realReadOnlyRoots.some((root) => withinRoot(real, root))
    ) {
      throw new FileError("permission_denied", "Image path is outside the workspace.", input);
    }
    return lexical;
  };

  const assertRealWorkspacePath = async (absolutePath: string, input: string): Promise<void> => {
    // Keep the same resolution spelling as `realRoots` (the sync helper), especially on Windows
    // where async/sync realpath can differ in drive-letter / extended-prefix normalization.
    const real = realpathAllowMissing(absolutePath);
    if (!withinRoot(real, realRoots[0]!) || realReadOnlyRoots.some((root) => withinRoot(real, root))) {
      throw new FileError("permission_denied", "Image path is outside the workspace.", input);
    }
  };

  const checkWorkspaceFileTarget = async (input: string): Promise<void> => {
    const target = workspaceOnly(input);
    try {
      await fs.lstat(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    throw new FileError("invalid", "Image destination already exists.", input);
  };

  const filesystem: CoreEnvFs = {
    readFile: (async (filePath: string, encoding?: string) => {
      const fullPath = resolvePath(filePath);
      if (encoding === "buffer") {
        return fs.readFile(fullPath);
      }
      return fs.readFile(fullPath, "utf-8");
    }) as CoreEnvFs["readFile"],

    /**
     * Byte-window read, so a tail-anchored consumer never pulls the whole file.
     *
     * A single `read()` is not guaranteed to fill the buffer (the kernel may return short), so
     * this loops until the window is satisfied or EOF. Decoding is lenient on purpose: the edges
     * of a range can split a multi-byte character, and the caller discards partial lines anyway.
     */
    readFileRange: async (filePath: string, start: number, end: number) => {
      const fullPath = resolvePath(filePath);
      const from = Math.max(0, Math.floor(start));
      const length = Math.max(0, Math.floor(end) - from);
      if (length === 0) return "";

      let handle: fsSync.promises.FileHandle | null = null;
      try {
        handle = await fs.open(fullPath, "r");
        const buffer = Buffer.allocUnsafe(length);
        let filled = 0;
        while (filled < length) {
          const { bytesRead } = await handle.read(buffer, filled, length - filled, from + filled);
          if (bytesRead === 0) break;
          filled += bytesRead;
        }
        return buffer.subarray(0, filled).toString("utf-8");
      } finally {
        await handle?.close().catch(() => undefined);
      }
    },

    readWorkspaceFileBounded: async (input, maxBytes) => {
      const target = workspaceOnly(input);
      // Nonblocking open avoids waiting on a substituted FIFO before we can fstat it.
      const handle = await fs.open(
        target,
        fsSync.constants.O_RDONLY | fsSync.constants.O_NOFOLLOW | fsSync.constants.O_NONBLOCK
      );
      try {
        // Re-check after open: an intermediate directory replaced by a symlink between the preflight
        // check and open must not turn the read into an out-of-workspace file. On Linux the opened
        // descriptor's own path gives the strongest check available without openat2.
        await assertRealWorkspacePath(target, input);
        if (process.platform === "linux") {
          try {
            const opened = await fs.realpath(`/proc/self/fd/${handle.fd}`);
            if (!withinRoot(opened, realRoots[0]!) || realReadOnlyRoots.some((root) => withinRoot(opened, root))) {
              throw new FileError("permission_denied", "Image path is outside the workspace.", input);
            }
          } catch (error) {
            if (error instanceof FileError) throw error;
            throw new FileError(
              "permission_denied",
              "Could not verify the workspace image path (procfs unavailable or path changed).",
              input
            );
          }
        }
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > maxBytes || !Number.isSafeInteger(maxBytes) || maxBytes < 0) {
          throw new FileError("invalid", "Reference is not a regular file or exceeds the image size limit.", input);
        }
        const data = Buffer.alloc(stat.size + 1);
        let offset = 0;
        while (offset < data.length) {
          const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        if (offset > maxBytes || offset > stat.size)
          throw new FileError("invalid", "Reference changed while being read.", input);
        return data.subarray(0, offset);
      } finally {
        await handle.close();
      }
    },
    checkWorkspaceFileTarget,
    writeWorkspaceFileExclusive: async (input, data) => {
      await checkWorkspaceFileTarget(input);
      let target = workspaceOnly(input);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await assertRealWorkspacePath(path.dirname(target), input);
      target = workspaceOnly(input);
      const parent = path.dirname(target);
      const directory = await fs.mkdtemp(path.join(parent, ".codent-image-"));
      const temp = path.join(directory, "image.png");
      let linked = false;
      try {
        await assertRealWorkspacePath(directory, input);
        await fs.writeFile(temp, data, { flag: "wx", mode: 0o600 });
        await assertRealWorkspacePath(temp, input);
        // A link publishes the complete file and fails atomically if a concurrent writer won.
        const destination = workspaceOnly(input);
        await fs.link(temp, destination);
        linked = true;
        await assertRealWorkspacePath(destination, input);
      } catch (error) {
        if (linked) await fs.unlink(target).catch(() => undefined);
        throw error;
      } finally {
        await fs.unlink(temp).catch(() => undefined);
        await fs.rmdir(directory).catch(() => undefined);
      }
    },
    stat: async (filePath: string) => {
      const fullPath = resolvePath(filePath);
      const stats = await fs.stat(fullPath);
      return {
        size: stats.size,
        isDirectory: stats.isDirectory(),
        isFile: stats.isFile(),
        mtime: stats.mtime,
        // Permission bits only: callers restore them onto a temp file before renaming it into
        // place, so file-type bits from `stats.mode` would be wrong input.
        mode: stats.mode & 0o777,
      };
    },

    chmod: async (filePath: string, mode: number) => {
      const fullPath = resolveWritePath(filePath);
      await fs.chmod(fullPath, mode);
    },

    // External search binaries bypass `CoreEnv.fs`; expose the same real-path gate so
    // `resolveSearchPath` can reject an in-root symlink pointing outside the workspace.
    realpath: async (filePath: string) => realpathAllowMissing(resolvePath(filePath)),

    writeFile: async (filePath: string, content: string | Uint8Array, options?: { mode?: number }) => {
      const fullPath = resolveWritePath(filePath);
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      if (typeof content === "string") {
        await fs.writeFile(fullPath, content, { encoding: "utf-8", ...options });
      } else {
        await fs.writeFile(fullPath, content, options);
      }
    },

    readdir: async (dirPath: string) => {
      const fullPath = resolvePath(dirPath);
      const entries = await fs.readdir(fullPath, { withFileTypes: true });
      const result: Array<{ name: string; type: "file" | "directory"; size?: number; modified?: Date }> = [];

      for (const entry of entries) {
        const entryPath = path.join(fullPath, entry.name);
        let size: number | undefined;
        let modified: Date | undefined;

        try {
          const stats = await fs.stat(entryPath);
          size = stats.size;
          modified = stats.mtime;
        } catch {
          // Ignore stat errors for individual entries
        }

        result.push({
          name: entry.name,
          type: entry.isDirectory() ? "directory" : "file",
          size,
          modified,
        });
      }

      return result;
    },

    mkdir: async (dirPath: string) => {
      const fullPath = resolveWritePath(dirPath);
      await fs.mkdir(fullPath, { recursive: true });
    },

    exists: async (filePath: string) => {
      const fullPath = resolvePath(filePath);
      try {
        await fs.access(fullPath);
        return true;
      } catch {
        return false;
      }
    },

    remove: async (filePath: string) => {
      const fullPath = resolveWritePath(filePath);
      const stats = await fs.stat(fullPath);
      if (stats.isDirectory()) {
        await fs.rm(fullPath, { recursive: true, force: true });
      } else {
        await fs.unlink(fullPath);
      }
    },

    appendFile: async (filePath: string, content: string) => {
      const fullPath = resolveWritePath(filePath);
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.appendFile(fullPath, content, "utf-8");
    },

    rename: async (oldPath: string, newPath: string) => {
      const fullOldPath = resolveWritePath(oldPath);
      const fullNewPath = resolveWritePath(newPath);
      await fs.mkdir(path.dirname(fullNewPath), { recursive: true });
      await fs.rename(fullOldPath, fullNewPath);
    },

    // Synchronous pair — for crash/exit paths that cannot await (see AgentLog).
    appendFileSync: (filePath: string, content: string) => {
      const fullPath = resolveWritePath(filePath);
      fsSync.mkdirSync(path.dirname(fullPath), { recursive: true });
      fsSync.appendFileSync(fullPath, content, "utf-8");
    },

    mkdirSync: (dirPath: string) => {
      fsSync.mkdirSync(resolveWritePath(dirPath), { recursive: true });
    },

    existsSync: (filePath: string) => {
      try {
        return fsSync.existsSync(resolvePath(filePath));
      } catch {
        return false;
      }
    },
  };

  return { rootPath, filesystem, resolvePath };
}
