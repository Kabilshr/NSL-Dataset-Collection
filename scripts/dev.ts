#!/usr/bin/env bun
/** Development: Go API + Vite dev server, one terminal, graceful shutdown. */
import { join } from "node:path";
import { installSignalHandlers, shutdownChildren, spawnChild } from "./lib/proc";
import { findBin, root, toolEnv } from "./lib/tools";

const go = findBin("go");
if (!go) {
  console.error("Go not found. Install Go or place it in .tools/go.");
  process.exit(1);
}
const addr = process.env.NSL_ADDR ?? "127.0.0.1:8787";
const children = [
  spawnChild("api", [go, "run", "./cmd/nsl-server", "--addr", addr, "--data", process.env.NSL_DATA ?? join(root, "data")], join(root, "apps/server"), toolEnv()),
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
