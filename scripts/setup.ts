/**
 * Project dependency setup. Installs only project-local dependencies; it never
 * runs sudo, package managers, or system-wide installs.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { commandOutput, findBin, root, toolEnv } from "./lib/tools";

let failures = 0;

function report(label: string, value: string | null, hint: string) {
  if (value) {
    console.log(`  ok   ${label}: ${value}`);
  } else {
    failures++;
    console.log(`  MISS ${label}: ${hint}`);
  }
}

console.log("NSL collector setup\n");
console.log("External tools");
report("bun", Bun.version, "install Bun 1.3+ from https://bun.sh");
report("go", commandOutput([findBin("go") ?? "go", "version"]), "install Go or place it in .tools/go");
report("uv", commandOutput([findBin("uv") ?? "uv", "--version"]), "install uv from https://docs.astral.sh/uv/");
report("ffmpeg", commandOutput([findBin("ffmpeg") ?? "ffmpeg", "-version"]), "install FFmpeg or place it in .tools/ffmpeg");
report("ffprobe", commandOutput([findBin("ffprobe") ?? "ffprobe", "-version"]), "install FFmpeg/ffprobe");
report("python3", commandOutput([findBin("python3") ?? "python3", "--version"]), "install a native Python 3.11 for MediaPipe");

console.log("\nProject dependencies");
const install = Bun.spawnSync(["bun", "install"], { cwd: root, stdout: "inherit", stderr: "inherit", env: toolEnv() });
if (install.exitCode === 0) console.log("  ok   JavaScript workspace dependencies");
else {
  failures++;
  console.log("  FAIL bun install");
}
if (existsSync(join(root, "apps/server/go.mod"))) {
  const go = Bun.spawnSync([findBin("go") ?? "go", "mod", "download"], { cwd: join(root, "apps/server"), stdout: "inherit", stderr: "inherit", env: toolEnv() });
  if (go.exitCode === 0) console.log("  ok   Go modules downloaded");
  else {
    failures++;
    console.log("  FAIL go mod download");
  }
}

const workerDir = join(root, "workers/vision");
if (existsSync(join(workerDir, "pyproject.toml")) && findBin("uv")) {
  console.log("\nVision worker (optional, ~100 MB with MediaPipe)");
  const sync = Bun.spawnSync([findBin("uv") ?? "uv", "sync"], { cwd: workerDir, stdout: "inherit", stderr: "inherit", env: toolEnv() });
  if (sync.exitCode !== 0) {
    console.log("  WARN uv sync failed; collection still works, boundary proposals will be anchor-only");
  } else {
    console.log("  ok   uv environment ready");
  }
}

console.log(`\nDone with ${failures} blocking issue(s).`);
if (failures > 0) process.exit(1);
