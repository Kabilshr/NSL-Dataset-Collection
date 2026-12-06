#!/usr/bin/env bun
/** Development: Go API + Vite dev server, one terminal, graceful shutdown. */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { installSignalHandlers, shutdownChildren, spawnChild } from "./lib/proc";
import { findBin, root, toolEnv } from "./lib/tools";

const go = findBin("go");
if (!go) {
  console.error("Go not found. Install Go or place it in .tools/go.");
  process.exit(1);
}
const binDir = join(root, "apps/server/bin");
mkdirSync(binDir, { recursive: true });
const bin = join(binDir, process.platform === "win32" ? "nsl-server-dev.exe" : "nsl-server-dev");
// Build once and run the binary directly: `go run` leaves an orphaned child when
// the wrapper is signalled, which breaks single-terminal shutdown.
const build = Bun.spawnSync([go, "build", "-o", bin, "./cmd/nsl-server"], {
  cwd: join(root, "apps/server"),
  stdout: "inherit",
  stderr: "inherit",
  env: toolEnv(),
});
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);

const addr = process.env.NSL_ADDR ?? "127.0.0.1:8787";
const dataDir = process.env.NSL_DATA ?? join(root, "data");
const children = [
  spawnChild("api", [bin, "--addr", addr, "--data", dataDir], root, toolEnv()),
  spawnChild("web", [findBin("bun") ?? "bun", "run", "dev"], join(root, "apps/web"), toolEnv()),
];
installSignalHandlers(children);

const watcher = setInterval(() => {
  for (const child of children) {
    if (child.proc.exitCode !== null) {
      console.error(`${child.name} exited with ${child.proc.exitCode}; stopping dev session`);
      void shutdownChildren(children).then(() => process.exit(child.proc.exitCode ?? 1));
      clearInterval(watcher);
      return;
    }
  }
}, 500);
