/**
 * One-command preparation + launch support. Every step is incremental and
 * idempotent: nothing is reinstalled, rebuilt or re-downloaded unless stale.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { commandOutput, findBin, root, toolEnv } from "./lib/tools";
import { buildIdentity, goBuildFlags, matchesBuild, recordBuild, webBuildEnv } from "./lib/build-identity";

export class StartupError extends Error {}

function fail(message: string, hint?: string): never {
  throw new StartupError(hint ? `${message}\n  → ${hint}` : message);
}

export function requireBin(name: string, hint: string): string {
  const found = findBin(name);
  if (!found) fail(`${name} not found`, hint);
  return found!;
}

/** True when any file under `dirs` (or listed `files`) is newer than `target`. */
export function isStale(target: string, dirs: string[], files: string[] = []): boolean {
  if (!existsSync(target)) return true;
  const targetMs = statSync(target).mtimeMs;
  const newest = (path: string): number => {
    const st = statSync(path);
    if (!st.isDirectory()) return st.mtimeMs;
    let newestMs = st.mtimeMs;
    for (const entry of readdirSync(path)) {
      if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
      newestMs = Math.max(newestMs, newest(join(path, entry)));
    }
    return newestMs;
  };
  for (const dir of dirs) {
    if (existsSync(dir) && newest(dir) > targetMs) return true;
  }
  for (const file of files) {
    if (existsSync(file) && statSync(file).mtimeMs > targetMs) return true;
  }
  return false;
}

export function logStep(label: string): void {
  console.log(`[OK] ${label}`);
}

export interface PreparedPaths {
  go: string;
  ffmpeg: string;
  ffprobe: string;
  serverBinary: string;
  webIndex: string;
}

/** Verify or provision everything the application needs, incrementally. */
export function prepare(verbose = false): PreparedPaths {
  const say = (msg: string) => {
    if (verbose) console.log(msg);
  };

  // Tools
  const go = requireBin("go", "install Go or place it in .tools/go (see README)");
  const uv = requireBin("uv", "install uv from https://docs.astral.sh/uv/");
  const ffmpeg = requireBin("ffmpeg", "install FFmpeg or place it in .tools/ffmpeg");
  const ffprobe = requireBin("ffprobe", "install FFmpeg/ffprobe");
  say(`go=${go} uv=${uv} ffmpeg=${ffmpeg}`);
  logStep("Tools (Bun, Go, uv, FFmpeg, ffprobe)");

  // JS dependencies: a stamp avoids reinstalling on every launch; the stamp is
  // only stale when node_modules is missing or package.json/bun.lock changed.
  const nodeModules = join(root, "node_modules");
  const depsStamp = join(root, ".tools/deps.stamp");
  if (isStale(depsStamp, [], [join(root, "package.json"), join(root, "bun.lock")]) || !existsSync(nodeModules)) {
    say("installing JavaScript dependencies…");
    const install = Bun.spawnSync(["bun", "install"], { cwd: root, stdout: "pipe", stderr: "pipe", env: toolEnv() });
    if (install.exitCode !== 0) fail("bun install failed", install.stderr.toString().trim());
    Bun.write(depsStamp, String(Date.now()));
  }
  logStep("JavaScript dependencies");

  // Python worker environment (uv managed, on demand only).
  const workerDir = join(root, "workers/vision");
  const workerPython = join(workerDir, ".venv/bin/python");
  if (existsSync(join(workerDir, "pyproject.toml"))) {
    const pyStale = !existsSync(workerPython) || isStale(join(workerDir, ".venv"), [], [join(workerDir, "pyproject.toml"), join(workerDir, "uv.lock")]);
    if (pyStale) {
      say("syncing Python environment (uv)…");
      const sync = Bun.spawnSync([uv, "sync"], { cwd: workerDir, stdout: "pipe", stderr: "pipe", env: toolEnv() });
      if (sync.exitCode !== 0) logStep("Python environment (MediaPipe unavailable; quality checks disabled)");
      else logStep("Python environment");
    } else {
      logStep("Python environment");
    }
    const probe = Bun.spawnSync([workerPython, "-c", "import mediapipe, cv2"], { stdout: "pipe", stderr: "pipe", env: toolEnv() });
    if (probe.exitCode !== 0) console.log("[WARN] Python MediaPipe/OpenCV import failed; live quality checks will report unavailable");
  } else {
    logStep("Python environment (worker not present)");
  }

  // Browser MediaPipe models: detected here, never discovered mid-recording.
  const modelDir = join(root, "apps/web/public/models");
  const requiredModels = ["hand_landmarker.task", "face_landmarker.task", "pose_landmarker_lite.task"];
  const missing = requiredModels.filter((name) => !existsSync(join(modelDir, name)));
  if (missing.length > 0) {
    say(`fetching browser models: ${missing.join(", ")}`);
    const fetch = Bun.spawnSync(["bun", "run", "scripts/fetch-web-models.ts"], { cwd: root, stdout: "pipe", stderr: "pipe", env: toolEnv() });
    if (fetch.exitCode !== 0) {
      fail("MediaPipe browser models are missing and could not be downloaded", fetch.stderr.toString().trim() || "connect to the internet once, then retry");
    }
  }
  logStep("MediaPipe models (browser + worker)");

  // Storage sanity (the server applies migrations on startup).
  const dataDir = process.env.NSL_DATA ? process.env.NSL_DATA : join(root, "data");
  try {
    const probeFile = join(dataDir, ".startup-probe");
    Bun.write(probeFile, "ok");
    require("node:fs").unlinkSync(probeFile);
  } catch {
    fail(`data directory is not writable: ${dataDir}`, "choose a writable NSL_DATA path or fix permissions");
  }
  logStep("Storage + database (migrations apply on launch)");

  // Frontend build when sources are newer than dist.
  const identity = buildIdentity();
  const webIndex = join(root, "apps/web/dist/index.html");
  const webStale = !matchesBuild(webIndex, identity) || isStale(webIndex, [join(root, "apps/web/src")], [
    join(root, "apps/web/package.json"),
    join(root, "apps/web/index.html"),
    join(root, "apps/web/vite.config.ts"),
    join(root, "apps/web/tsconfig.json"),
    join(root, "packages/contracts/src/types.ts"),
  ]);
  if (webStale) {
    say("building frontend…");
    const build = Bun.spawnSync(["bun", "run", "build"], { cwd: join(root, "apps/web"), stdout: "pipe", stderr: "pipe", env: webBuildEnv(identity) });
    if (build.exitCode !== 0) fail("frontend build failed", build.stderr.toString().trim());
    recordBuild(webIndex, identity);
  }
  logStep("Frontend");

  // Backend binary when Go sources are newer than the binary.
  const serverBinary = join(root, "apps/server/bin", process.platform === "win32" ? "nsl-server.exe" : "nsl-server");
  const goStale = !matchesBuild(serverBinary, identity) || isStale(serverBinary, [join(root, "apps/server/internal"), join(root, "apps/server/cmd")], [
    join(root, "apps/server/go.mod"),
    join(root, "apps/server/go.sum"),
  ]);
  if (goStale) {
    say("building backend…");
    const build = Bun.spawnSync([go, "build", "-trimpath", "-ldflags", goBuildFlags(identity), "-o", serverBinary, "./cmd/nsl-server"], {
      cwd: join(root, "apps/server"),
      stdout: "pipe",
      stderr: "pipe",
      env: toolEnv(),
    });
    if (build.exitCode !== 0) fail("backend build failed", build.stderr.toString().trim());
    recordBuild(serverBinary, identity);
  }
  logStep("Backend");

  return { go, ffmpeg, ffprobe, serverBinary, webIndex };
}

/** Ensure the standard port is free; never silently choose another port. */
export function assertPortFree(port = 8787): void {
  const net = require("node:net") as typeof import("node:net");
  const result = Bun.spawnSync(["lsof", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN"], { stdout: "pipe", stderr: "pipe" });
  const output = result.stdout.toString().trim();
  if (output) {
    const owner = output.split("\n")[1]?.trim().split(/\s+/)[0] ?? "unknown process";
    fail(
      `port ${port} is already in use (${owner})`,
      `stop the existing collector (Ctrl+C in its terminal or kill the process), then run bun run start again`,
    );
  }
  void net;
}

export function workerCommand(): { python: string; script: string } {
  return {
    python: join(root, "workers/vision/.venv/bin/python"),
    script: join(root, "workers/vision/worker.py"),
  };
}
