#!/usr/bin/env bun
/** Build the web UI and the Go binary used by `bun run start`. */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { findBin, root, toolEnv } from "./lib/tools";
import { buildIdentity, goBuildFlags, recordBuild, webBuildEnv } from "./lib/build-identity";

const identity = buildIdentity();

const webDir = join(root, "apps/web");
if (!existsSync(join(webDir, "package.json"))) {
  console.error("apps/web/package.json missing");
  process.exit(1);
}
const web = Bun.spawnSync([findBin("bun") ?? "bun", "run", "build"], { cwd: webDir, stdout: "inherit", stderr: "inherit", env: webBuildEnv(identity) });
if (web.exitCode !== 0) process.exit(web.exitCode ?? 1);
recordBuild(join(webDir, "dist/index.html"), identity);

const go = findBin("go");
if (!go) {
  console.error("Go not found; cannot build the server");
  process.exit(1);
}
const outDir = join(root, "apps/server/bin");
mkdirSync(outDir, { recursive: true });
const out = join(outDir, process.platform === "win32" ? "nsl-server.exe" : "nsl-server");
const build = Bun.spawnSync([go, "build", "-trimpath", "-ldflags", goBuildFlags(identity), "-o", out, "./cmd/nsl-server"], {
  cwd: join(root, "apps/server"),
  stdout: "inherit",
  stderr: "inherit",
  env: toolEnv(),
});
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);
recordBuild(out, identity);
console.log(`built ${out} (${identity.commit}, ${identity.builtAt})`);
