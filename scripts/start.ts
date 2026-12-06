#!/usr/bin/env bun
/** Start the compiled server serving apps/web/dist on loopback. */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { installSignalHandlers, spawnChild } from "./lib/proc";
import { root, toolEnv } from "./lib/tools";

const bin = join(root, "apps/server/bin", process.platform === "win32" ? "nsl-server.exe" : "nsl-server");
if (!existsSync(bin)) {
  console.error("server binary missing; run `bun run build` first");
  process.exit(1);
}
const dist = join(root, "apps/web/dist");
if (!existsSync(join(dist, "index.html"))) {
  console.error("web build missing; run `bun run build` first");
  process.exit(1);
}
const children = [
  spawnChild(
    "server",
    [bin, "--addr", process.env.NSL_ADDR ?? "127.0.0.1:8787", "--data", process.env.NSL_DATA ?? join(root, "data"), "--web", dist],
    root,
    toolEnv(),
  ),
];
installSignalHandlers(children);
children[0].proc.exited.then((code) => process.exit(code));
