/**
 * Child process for `validate-extension-flush.mjs` section 12.
 *
 * The property under test can only be observed on a real signal: Node does NOT run `exit` handlers
 * when a signal terminates the process, so before the guard a container `SIGTERM` dropped the last
 * buffered log batch. This process leaves an entry buffered (long flush interval), sends itself the
 * signal, and lets the wiring decide how it ends.
 *
 * Usage: node signal-wiring-child.mjs <rootPath> <logDir> <counter|host>
 *   counter — no host handler: the guard must flush and exit 143 itself.
 *   host    — a handler registered BEFORE the guards writes a marker and exits 7; the guard must
 *             flush the buffer and then step aside (no 143, no double exit).
 */

import fs from "node:fs";
import path from "node:path";

import {
  AgentLog,
  clearCoreEnv,
  createLogExtension,
  installAgentLogProcessGuards,
  registerCoreEnv,
} from "../../dist/dev.mjs";

const [rootPath, logDir, mode] = process.argv.slice(2);
const toAbs = (p) => (path.isAbsolute(p) ? p : path.join(rootPath, p));
const marker = path.join(logDir, "host-handled");

clearCoreEnv();
registerCoreEnv({
  rootPath,
  path: {
    join: (...p) => p.join("/"),
    dirname: (p) => p.split("/").slice(0, -1).join("/") || "/",
    isAbsolute: path.isAbsolute,
    normalize: path.normalize,
    relative: path.relative,
    resolve: (...p) => path.resolve(...p),
  },
  getPlatform: async () => "linux",
  getArch: async () => "x64",
  getEnv: async () => ({}),
  homedir: async () => rootPath,
  fs: {
    readFile: async (p, encoding) => fs.promises.readFile(toAbs(p), encoding),
    writeFile: async (p, content) => fs.promises.writeFile(toAbs(p), content),
    appendFile: async (p, content) => fs.promises.appendFile(toAbs(p), content, "utf8"),
    appendFileSync: (p, content) => fs.appendFileSync(toAbs(p), content, "utf8"),
    mkdir: async (p) => void (await fs.promises.mkdir(toAbs(p), { recursive: true })),
    mkdirSync: (p) => fs.mkdirSync(toAbs(p), { recursive: true }),
    exists: async (p) =>
      fs.promises.access(toAbs(p)).then(
        () => true,
        () => false
      ),
    existsSync: (p) => fs.existsSync(toAbs(p)),
    stat: async (p) => {
      const st = await fs.promises.stat(toAbs(p));
      return { isDirectory: st.isDirectory(), isFile: st.isFile(), size: st.size, mtime: st.mtime };
    },
    remove: async (p) => fs.promises.rm(toAbs(p), { recursive: true, force: true }),
    readdir: async () => [],
  },
  runCommand: async () => ({ stdout: "", stderr: "", code: 0 }),
  exec: async () => ({ stdout: "", stderr: "", code: 0 }),
  fetch: async () => new Response(),
});

if (mode === "host") {
  // Registered BEFORE the guards, so at fire time `listenerCount` is 2 and the guard must only flush.
  process.on("SIGTERM", () => {
    // The sink creates the log dir on its first flush; this handler runs BEFORE that.
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(marker, "handled");
    process.exit(7);
  });
}

installAgentLogProcessGuards();

const ext = createLogExtension({ resolveLog: () => null });
const log = new AgentLog();
// A long interval: no timer can fire before the signal, so only the signal path can land the entry.
ext.attachSink(log, { dir: logDir, filename: "agent.log", flushIntervalMs: 10_000 });
ext.start();

log.info("system", "written-before-sigterm");

// Keep the loop alive until the signal is delivered, with a hard cap so a broken wiring cannot hang
// the validator (the parent also passes a timeout).
setTimeout(() => process.exit(99), 5_000);
process.kill(process.pid, "SIGTERM");
