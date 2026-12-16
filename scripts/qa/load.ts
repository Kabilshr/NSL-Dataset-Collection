/**
 * Accelerated counterpart to scripts/benchmark.ts. Streams a decodable synthetic
 * WebM in bounded chunks, asserts durable timeline and playable source, and
 * samples the actual compiled Go process (not a `go run` wrapper).
 */
import assert from "node:assert/strict";
import { readdirSync, statfsSync, statSync } from "node:fs";
import { join } from "node:path";
import { artifacts, chunk, generateVideo, sandbox, startRecording, until, vocabulary } from "./fixture";

const durations = process.argv.slice(2).map(Number);
if (durations.length === 0) durations.push(5, 30, 60);
if (durations.some((minutes) => ![1, 5, 30, 60].includes(minutes))) throw new Error("Use 1, 5, 30 or 60 minutes");
const chunkLimit = 64 * 1024;
const percentile = (values: number[], p: number) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * p) - 1];
};

function usage(path: string): { bytes: number; partBytes: number; partFiles: number } {
  const result = { bytes: 0, partBytes: 0, partFiles: 0 };
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const full = join(path, entry.name);
    if (entry.isDirectory()) {
      const nested = usage(full);
      result.bytes += nested.bytes;
      result.partBytes += nested.partBytes;
      result.partFiles += nested.partFiles;
    } else if (entry.isFile()) {
      try {
        const size = statSync(full).size;
        result.bytes += size;
        if (entry.name.endsWith(".part")) {
          result.partFiles++;
          result.partBytes += size;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
  return result;
}

function processSample(pid: number) {
  const result = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,rss=,%cpu=,comm="]);
  assert.equal(result.exitCode, 0);
  const rows = result.stdout.toString().trim().split("\n").flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\d.]+)\s+(.*)$/);
    return match ? [{ pid: +match[1], parent: +match[2], rssKiB: +match[3], cpuPercent: +match[4], command: match[5] }] : [];
  });
  const own = rows.find((row) => row.pid === pid);
  assert(own, "server process disappeared during sampling");
  const descendants = new Set([pid]);
  for (let previous = 0; previous !== descendants.size;) {
    previous = descendants.size;
    for (const row of rows) if (descendants.has(row.parent)) descendants.add(row.pid);
  }
  const workers = rows.filter((row) => row.pid !== pid && descendants.has(row.pid));
  return {
    rssKiB: own.rssKiB, cpuPercent: own.cpuPercent,
    ffmpeg: workers.filter((row) => /(^|\/)ffmpeg$/.test(row.command)).length,
    ffprobe: workers.filter((row) => /(^|\/)ffprobe$/.test(row.command)).length,
    python: workers.filter((row) => /(^|\/)python[\d.]*$/i.test(row.command)).length,
    descendants: workers.length,
  };
}

for (const minutes of durations) {
  const box = await sandbox();
  try {
    const fs = statfsSync(box.dir);
    const freeBeforeBytes = fs.bavail * fs.bsize;
    assert(freeBeforeBytes >= 1024 ** 3, "Need 1 GiB available before running QA load");
    const movie = join(box.dir, "load.webm");
    const generated = performance.now();
    generateVideo(movie, minutes * 60, false);
    const generateMs = performance.now() - generated;
    const media = Bun.file(movie);
    const bytes = media.size;
    assert(bytes > 0 && bytes <= 32 * 1024 ** 2, "Synthetic fixture exceeds budget");
    const server = await box.start();
    let timer: ReturnType<typeof setInterval> | undefined;
    try {
      const session = await startRecording(server, await vocabulary(server));
      const sampledAt = performance.now();
      let phase = "ingest";
      const observations: Array<ReturnType<typeof processSample> & ReturnType<typeof usage> & { elapsedMs: number; phase: string }> = [];
      const observe = () => observations.push({
        elapsedMs: Math.round(performance.now() - sampledAt), phase, ...processSample(server.pid), ...usage(box.dir),
      });
      observe();
      timer = setInterval(observe, 100);
      const latencies: number[] = [];
      const ingestAt = performance.now();
      let seq = 0;
      for (let offset = 0; offset < bytes; offset += chunkLimit) {
        const block = new Uint8Array(await media.slice(offset, offset + chunkLimit).arrayBuffer());
        const start = performance.now();
        // Byte offsets do not determine timestamps. Only the last block
        // completes the generated source, whose exact duration is known.
        const mediaMs = offset + block.length === bytes ? minutes * 60_000 : 0;
        const response = await chunk(server, session, ++seq, block, undefined, mediaMs);
        const ack = await response.json();
        assert.equal(response.status, 201, JSON.stringify(ack));
        assert.equal(ack.seq, seq);
        latencies.push(performance.now() - start);
      }
      const ingestMs = performance.now() - ingestAt;
      observe();
      const timeline = await server.api(`/sessions/${session.id}/timeline`);
      assert.equal(timeline.chunks.length, seq);
      assert.equal(timeline.chunks.reduce((total: number, item: any) => total + item.bytes, 0), bytes);

      phase = "finalize";
      const finishAt = performance.now();
      await server.post(`/sessions/${session.id}/finish`);
      const detail = await until(async () => {
        const current = await server.api(`/sessions/${session.id}`);
        assert.notEqual(current.state, "failed", JSON.stringify(current));
        return current.state === "completed" ? current : undefined;
      }, "decodable finalized source", 60_000);
      const finalizeMs = performance.now() - finishAt;
      const range = await server.request(`/sessions/${session.id}/source`, { headers: { Range: "bytes=0-15" } });
      assert.equal(range.status, 206);
      assert.equal((await range.arrayBuffer()).byteLength, 16);
      const sourceDurationMs = detail.sourceDurationMs ?? detail.durationMs;
      assert(Math.abs(sourceDurationMs - minutes * 60_000) <= 1000, `Unexpected duration ${sourceDurationMs}`);
      phase = "cleanup";
      await until(() => {
        const sample = processSample(server.pid);
        return sample.descendants === 0 ? true : undefined;
      }, "server child process cleanup");
      observe();
      const finalUsage = usage(box.dir);
      assert.equal(finalUsage.partFiles, 0, "Temporary output remains after clean finalization");
      const peak = (field: "rssKiB" | "cpuPercent" | "bytes" | "partBytes" | "ffmpeg" | "ffprobe" | "python") =>
        Math.max(...observations.map((row) => row[field]));
      const report = {
        minutes, sourceDurationMs, bytes, chunks: seq, generateMs, ingestMs, finalizeMs,
        inFlightRequests: 1, clientChunkLimitBytes: chunkLimit,
        durableAckMiBPerSecond: bytes / 2 ** 20 / (ingestMs / 1000),
        requestLatencyMs: { p50: percentile(latencies, .5), p95: percentile(latencies, .95), max: Math.max(...latencies) },
        rssKiB: { baseline: observations[0].rssKiB, peak: peak("rssKiB"), end: observations.at(-1)!.rssKiB },
        sampledGoCpuPercent: peak("cpuPercent"),
        sampledPeakChildren: { ffmpeg: peak("ffmpeg"), ffprobe: peak("ffprobe"), python: peak("python") },
        freeBeforeBytes, sampledPeakStorageBytes: peak("bytes"), sampledPeakPartBytes: peak("partBytes"),
        finalUsage, observations, note: "Accelerated decodable file upload. Not a camera or browser-memory test.",
      };
      await Bun.write(join(artifacts, `load-${minutes}m.json`), JSON.stringify(report, null, 2));
      const { observations: _, ...summary } = report;
      console.log(JSON.stringify(summary));
    } finally {
      clearInterval(timer);
      await server.stop();
    }
  } finally {
    box.clean();
  }
}
