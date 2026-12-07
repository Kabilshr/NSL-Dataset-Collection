/**
 * Fetches the MediaPipe Tasks models the in-browser quality monitor loads from
 * /models/. These are reproducible downloads, not source: they are gitignored.
 * Existing files are kept unless --force is passed.
 *
 * Run: bun run scripts/fetch-web-models.ts [--force]
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { root } from "./lib/tools";

const MODELS = [
  {
    name: "face_landmarker.task",
    url: "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
  },
  {
    name: "pose_landmarker_lite.task",
    url: "https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task",
  },
  {
    name: "hand_landmarker.task",
    url: "https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task",
  },
] as const;

const DEST = join(root, "apps/web/public/models");
const force = Bun.argv.slice(2).includes("--force");

let failures = 0;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function formatSize(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(2)} MiB (${bytes} bytes)`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

mkdirSync(DEST, { recursive: true });
console.log(`MediaPipe web models -> ${DEST}`);
console.log(`Mode: ${force ? "force download" : "skip existing"}\n`);

for (const model of MODELS) {
  const dest = join(DEST, model.name);
  if (!force && existsSync(dest)) {
    const bytes = new Uint8Array(await Bun.file(dest).arrayBuffer());
    console.log(`  skip ${model.name} (exists) ${formatSize(bytes.byteLength)} sha256=${sha256(bytes)}`);
    continue;
  }
  try {
    const response = await fetch(model.url);
    if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength === 0) throw new Error("empty response body");
    await Bun.write(dest, bytes);
    console.log(`  ok   ${model.name} ${formatSize(bytes.byteLength)} sha256=${sha256(bytes)}`);
  } catch (error) {
    failures += 1;
    console.log(`  FAIL ${model.name}: ${message(error)}`);
  }
}

if (failures > 0) {
  console.log(`\n${failures} model file(s) missing. Check the network and rerun.`);
  process.exit(1);
}

console.log("\nAll web model files present.");
