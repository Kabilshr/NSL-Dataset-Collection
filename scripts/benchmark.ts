#!/usr/bin/env bun
/**
 * End-to-end ingest memory harness. Uploads synthetic chunks at a fixed cadence
 * and samples the server's RSS. It reports only what it measures on this machine;
 * it does not imply target-device results.
 *
 * Usage: bun run scripts/benchmark.ts [--minutes 2] [--chunk-kb 256] [--interval-ms 1000]
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findBin, root, toolEnv } from "./lib/tools";

const args = process.argv.slice(2);
const arg = (name: string, def: number) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : def;
};
const minutes = arg("minutes", 2);
const chunkKb = arg("chunk-kb", 256);
const intervalMs = arg("interval-ms", 1000);
const port = 8799;
const base = `http://127.0.0.1:${port}/api/v1`;
const dataDir = mkdtempSync(join(tmpdir(), "nsl-bench-"));

const bin = join(root, "apps/server/bin", process.platform === "win32" ? "nsl-server.exe" : "nsl-server");
const go = findBin("go");
if (!go && !(await Bun.file(bin).exists())) {
  console.error("build the server first: bun run build");
  process.exit(1);
}
const cmd = (await Bun.file(bin).exists())
  ? [bin]
  : [go!, "run", "./cmd/nsl-server"];
const server = Bun.spawn(
  [...cmd, "--addr", `127.0.0.1:${port}`, "--data", dataDir],
  { cwd: join(root, "apps/server"), env: toolEnv(), stdout: "ignore", stderr: "pipe" },
);

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(base + path, init);
  if (!res.ok) throw new Error(`${path} -> ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}
const post = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
  api<any>(path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });

async function waitForServer() {
  for (let i = 0; i < 100; i++) {
    try {
      await api("/health");
      return;
    } catch {
      await Bun.sleep(200);
    }
  }
  throw new Error("server did not start");
}

function rssKb(pid: number): number {
  const out = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)]);
  return Number(out.stdout.toString().trim()) || 0;
}

try {
  await waitForServer();
  const p = await post("/participants", {});
  await post(`/participants/${p.id}/consents`, { version: "bench", scopeTraining: true, scopeRetention: true });
  const form = new FormData();
  form.append("file", new Blob(["sign_id,label_ne\nS1,क\n"]), "bench.csv");
  const imp = await api<any>("/vocabulary/imports", { method: "POST", body: form });
  const session = await post("/sessions", { participantId: p.id, vocabularyImportId: imp.id });
  const started = await post(`/sessions/${session.id}/start`);

  const pid = server.pid;
  const baseline = rssKb(pid);
  const peakSamples: number[] = [baseline];
  const chunk = new Uint8Array(chunkKb * 1024).fill(7);
  const hash = new Bun.CryptoHasher("sha256").update(chunk).digest("hex");
  const total = Math.max(1, Math.round((minutes * 60_000) / intervalMs));
  const startedAt = Date.now();

  for (let seq = 1; seq <= total; seq++) {
    const url = `${base}/sessions/${session.id}/chunks?seq=${seq}&sha256=${hash}&mediaMs=${(seq - 1) * intervalMs}&wallMs=${Date.now()}`;
    const res = await fetch(url, { method: "POST", headers: { "X-NSL-Ingest": started.ingestToken, "Content-Type": "application/octet-stream" }, body: chunk });
    if (!res.ok) throw new Error(`chunk ${seq}: ${res.status} ${await res.text()}`);
    if (seq % 5 === 0) peakSamples.push(rssKb(pid));
    await Bun.sleep(intervalMs);
  }
  const peak = Math.max(...peakSamples);
  const report = {
    measuredAt: new Date().toISOString(),
    machine: { platform: process.platform, arch: process.arch },
    durationSeconds: Math.round((Date.now() - startedAt) / 1000),
    chunks: total,
    chunkKb,
    rssBaselineKb: baseline,
    rssPeakKb: peak,
    rssGrowthKb: peak - baseline,
    note: "Loopback synthetic ingest on this machine only. Not a target-device 30/60-minute result.",
  };
  mkdirSync(join(root, "data"), { recursive: true });
  const outPath = join(root, "data", `bench-${Date.now()}.json`);
  writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  console.log(`report: ${outPath}`);
} finally {
  server.kill("SIGTERM");
  await Bun.sleep(500);
  rmSync(dataDir, { recursive: true, force: true });
}
