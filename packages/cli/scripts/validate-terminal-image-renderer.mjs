/**
 * Build the renderer fixture before loading it. CI's validator runner invokes this file directly,
 * not its npm script, and a normal workspace build does not emit app/scripts/render-smoke/dist.
 * Keep the check in a child process so no fixture import can be linked before preparation finishes.
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, "../../app");
// No shell or pnpm shim: the same entry must work when node launches it on Windows and Linux.
const tsdownBin = join(dirname(require.resolve("tsdown/package.json")), "dist", "run.mjs");
const built = spawnSync(
  process.execPath,
  [tsdownBin, "--config", join(appRoot, "scripts/render-smoke/tsdown.config.ts")],
  { cwd: appRoot, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }
);
if (built.error || built.status !== 0) {
  console.error(built.stdout ?? "");
  console.error(built.stderr ?? "");
  console.error("terminal image renderer check FAILED: could not bundle the app fixture", built.error ?? "");
  process.exit(built.status || 1);
}
const ran = spawnSync(process.execPath, [join(here, "terminal-image-renderer-check.mjs")], {
  cwd: resolve(here, ".."),
  stdio: "inherit",
});
if (ran.error) console.error("terminal image renderer check FAILED: could not start check", ran.error);
process.exit(ran.status ?? 1);
