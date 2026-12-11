#!/usr/bin/env bun
/** Build the web UI and the Go binary used by `bun run start`. */
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { findBin, root, toolEnv } from "./lib/tools";

const git = (args: string[]) => {
  try {
    return Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" })
      .stdout.toString().trim();
  } catch {
    return "";
  }
};
const commit = git(["rev-parse", "--short", "HEAD"]) || "unknown";
const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]) || "unknown";
const builtAt = new Date().toISOString();
const buildEnv = {
  ...toolEnv(),
  NSL_BUILD_COMMIT: commit,
  NSL_BUILD_BRANCH: branch,
  NSL_BUILD_AT: builtAt,
};

const webDir = join(root, "apps/web");
if (!existsSync(join(webDir, "package.json"))) {
  console.error("apps/web/package.json missing");
  process.exit(1);
}
const web = Bun.spawnSync([findBin("bun") ?? "bun", "run", "build"], { cwd: webDir, stdout: "inherit", stderr: "inherit", env: buildEnv });
if (web.exitCode !== 0) process.exit(web.exitCode ?? 1);

const go = findBin("go");
if (!go) {
  console.error("Go not found; cannot build the server");
  process.exit(1);
}
const outDir = join(root, "apps/server/bin");
mkdirSync(outDir, { recursive: true });
const out = join(outDir, process.platform === "win32" ? "nsl-server.exe" : "nsl-server");
const ldflags = [
  `-X main.commit=${commit}`,
  `-X main.branch=${branch}`,
  `-X main.builtAt=${builtAt}`,
  `-X main.version=0.1.0+${commit}`,
].join(" ");
const build = Bun.spawnSync([go, "build", "-trimpath", "-ldflags", ldflags, "-o", out, "./cmd/nsl-server"], {
  cwd: join(root, "apps/server"),
  stdout: "inherit",
  stderr: "inherit",
  env: toolEnv(),
});
if (build.exitCode !== 0) process.exit(build.exitCode ?? 1);
console.log(`built ${out} (${commit}, ${builtAt})`);
