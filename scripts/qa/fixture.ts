import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type { Page } from "@playwright/test";
import { findBin, root, toolEnv } from "../lib/tools";

export const artifacts = join(root, "dev-artifacts", "qa");
export const defaultVolume = (dir: string) => join(dir, "volumes", "default");
export const longNepali = "यो स्वचालित परीक्षणका लागि बनाइएको असाधारण रूपमा लामो नेपाली शब्दावलीको उदाहरण हो";
export const longEnglish = "An intentionally long synthetic English vocabulary label for acceptance screenshots and overflow checks";
export const csv = `sign_id,label_ne,label_en,repetitions\nQA1,${longNepali},${longEnglish},2\nQA2,पानी,Water,2\n`;
const binary = join(root, "apps/server/bin", process.platform === "win32" ? "nsl-server.exe" : "nsl-server");

export async function sandbox() {
  if (!(await Bun.file(binary).exists())) throw new Error("Run bun run build first");
  mkdirSync(artifacts, { recursive: true });
  const dir = mkdtempSync(join(artifacts, "sandbox-"));
  // `bun run start` uses the default database name inside NSL_DATA; the fixture
  // must write synthetic feature rows into the same file it serves.
  const db = join(dir, process.env.QA_USE_START === "1" ? "nsl.db" : "synthetic.sqlite");
  try {
    const start = async () => {
      const served = process.env.QA_USE_START === "1";
      let address = "";
      let logs = "";
      let proc: ReturnType<typeof Bun.spawn>;
      let stderr: Promise<void>;
      const env = {
        ...toolEnv(),
        NSL_WORKER_PYTHON: join(dir, "disabled-python"),
        NSL_WORKER_SCRIPT: join(dir, "disabled-worker"),
        NSL_WORKER_MODELS: join(dir, "disabled-models"),
      };
      if (served) {
        // Exercise the real `bun run start` path (prepare + build staleness +
        // binary), not a directly spawned server with an explicit --web.
        const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
        const port = probe.port;
        probe.stop(true);
        address = `http://127.0.0.1:${port}`;
        proc = Bun.spawn(["bun", "run", "start"], {
          cwd: root,
          env: { ...env, NSL_DATA: dir, NSL_PORT: String(port) },
          stdout: "ignore", stderr: "pipe",
        });
      } else {
        proc = Bun.spawn([
          binary, "--addr", "127.0.0.1:0", "--data", dir, "--db", db,
          "--web", join(root, "apps/web/dist"), "--dev-origin", "",
        ], { cwd: dir, env, stdout: "ignore", stderr: "pipe" });
      }
      stderr = (async () => {
        for await (const line of proc.stderr.pipeThrough(new TextDecoderStream())) {
          logs = (logs + line).slice(-16_384);
          address ||= logs.match(/url=(http:\/\/127\.0\.0\.1:\d+)/)?.[1] ?? "";
        }
      })();
      const stop = async (signal: "SIGTERM" | "SIGKILL" = "SIGTERM") => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill(signal);
        const deadline = setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) proc.kill("SIGKILL");
        }, 12_000);
        try {
          await proc.exited;
          await stderr;
        } finally {
          clearTimeout(deadline);
        }
      };
      try {
        await until(async () => {
          if (proc.exitCode !== null) throw new Error(logs);
          if (!address) return;
          try {
            const response = await fetch(`${address}/api/v1/health`, { signal: AbortSignal.timeout(1000) });
            if (response.ok) {
              await response.body?.cancel();
              return true;
            }
          } catch {
            /* not listening yet */
          }
          return;
        }, served ? "served bun run start" : "isolated server");
      } catch (error) {
        await stop();
        throw error;
      }
      const request = (path: string, init?: RequestInit) => fetch(`${address}/api/v1${path}`, {
        signal: AbortSignal.timeout(10_000), ...init, redirect: "error",
      });
      async function api<T = any>(path: string, init?: RequestInit): Promise<T> {
        const response = await request(path, init);
        if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
        return response.json() as Promise<T>;
      }
      const post = (path: string, body?: unknown, headers?: HeadersInit) =>
        api(path, json("POST", body, headers));
      return { address, request, api, post, stop, pid: proc.pid, logs: () => logs };
    };
    return { dir, db, start, clean: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

export type Server = Awaited<ReturnType<Awaited<ReturnType<typeof sandbox>>["start"]>>;

export function json(method: string, body?: unknown, headers?: HeadersInit): RequestInit {
  const merged = new Headers(headers);
  merged.set("Content-Type", "application/json");
  return { method, headers: merged, body: body === undefined ? undefined : JSON.stringify(body) };
}

export async function until<T>(check: () => T | undefined | Promise<T | undefined>, description: string, timeout = 30_000): Promise<T> {
  const end = performance.now() + timeout;
  do {
    const result = await check();
    if (result !== undefined) return result;
    await Bun.sleep(100);
  } while (performance.now() < end);
  throw new Error(`Timed out waiting for ${description}`);
}

export async function vocabulary(server: Server) {
  const form = new FormData();
  form.append("file", new Blob([csv]), "synthetic-vocabulary.csv");
  const imported = await server.api("/vocabulary/imports", { method: "POST", body: form });
  await server.api("/collection/config", json("PUT", { importId: imported.id }));
  return imported.id as string;
}

export async function startRecording(server: Server, importId: string) {
  const participant = await server.post("/participants", {});
  await server.post(`/participants/${participant.id}/consents`, {
    version: "synthetic-qa", scopeTraining: true, scopeRetention: true, scopeSharing: false,
  });
  const session = await server.post("/sessions", { participantId: participant.id, vocabularyImportId: importId });
  const started = await server.post(`/sessions/${session.id}/start`);
  if (!started.ingestToken) throw new Error("Synthetic session has no ingest token");
  return { id: session.id as string, token: started.ingestToken as string };
}

export function generateVideo(path: string, seconds: number, moving = true, visualMarker = false) {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) throw new Error("Expected 1–3600 seconds");
  const ffmpeg = findBin("ffmpeg");
  if (!ffmpeg) throw new Error("FFmpeg is required");
  const source = visualMarker ? "testsrc2=size=640x360:rate=30"
    : moving ? "testsrc2=size=160x120:rate=12" : "color=c=blue:size=160x120:rate=5";
  const marker = "drawbox=x=0:y=0:w=100:h=100:color=red:t=fill:enable='lt(mod(t,3),1)',"
    + "drawbox=x=0:y=0:w=100:h=100:color=lime:t=fill:enable='between(mod(t,3),1,2)',"
    + "drawbox=x=0:y=0:w=100:h=100:color=blue:t=fill:enable='gte(mod(t,3),2)'";
  const run = Bun.spawnSync([
    ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-n", "-f", "lavfi", "-i", source,
    ...(visualMarker ? ["-vf", marker] : []),
    "-t", String(seconds), "-threads", "1", "-c:v", "libvpx", "-deadline", "realtime",
    "-g", "24", "-b:v", "100k", "-an", path,
  ], { env: toolEnv(), timeout: 180_000 });
  if (run.exitCode !== 0) throw new Error(`FFmpeg fixture failed: ${run.stderr}`);
}

/**
 * Exact-duration synthetic source for timestamp-sensitive reproductions.
 * 125 fps gives an 8 ms frame grid that ends on exact millisecond durations
 * such as 48,128 ms; the marker blocks keep source identity decodable.
 */
export function generateExactVideo(path: string, durationMs: number, visualMarker = true) {
  if (!Number.isInteger(durationMs) || durationMs < 1000 || durationMs > 3_600_000 || durationMs % 8 !== 0) {
    throw new Error("Expected an integer millisecond duration on the 8 ms 125 fps grid");
  }
  const ffmpeg = findBin("ffmpeg");
  if (!ffmpeg) throw new Error("FFmpeg is required");
  const marker = "drawbox=x=0:y=0:w=100:h=100:color=red:t=fill:enable='lt(mod(t,3),1)',"
    + "drawbox=x=0:y=0:w=100:h=100:color=lime:t=fill:enable='between(mod(t,3),1,2)',"
    + "drawbox=x=0:y=0:w=100:h=100:color=blue:t=fill:enable='gte(mod(t,3),2)'";
  const run = Bun.spawnSync([
    ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error", "-n", "-f", "lavfi", "-i",
    "testsrc2=size=160x120:rate=125",
    ...(visualMarker ? ["-vf", marker] : []),
    "-t", (durationMs / 1000).toFixed(3), "-threads", "1", "-c:v", "libvpx", "-deadline", "realtime",
    "-g", "24", "-b:v", "100k", "-an", path,
  ], { env: toolEnv(), timeout: 180_000 });
  if (run.exitCode !== 0) throw new Error(`FFmpeg exact fixture failed: ${run.stderr}`);
}

export function chunk(server: Server, { id, token }: { id: string; token: string }, seq: number, body: Uint8Array<ArrayBuffer>, hash?: string, mediaMs = 0) {
  const sha = hash ?? new Bun.CryptoHasher("sha256").update(body).digest("hex");
  return server.request(`/sessions/${id}/chunks?seq=${seq}&sha256=${sha}&mediaMs=${mediaMs}&wallMs=1`, {
    method: "POST", headers: { "X-NSL-Ingest": token, "Content-Type": "application/octet-stream" }, body,
  });
}

/** Real browser MediaRecorder WebM with visible source-time colors and no landmarks. */
export async function recorderReviewFixture(page: Page, server: Server, importId: string) {
  const session = await startRecording(server, importId);
  await page.goto(server.address);
  const parts = await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 240;
    canvas.height = 160;
    const ctx = canvas.getContext("2d")!;
    const colors = ["#f00", "#0f0", "#00f", "#ff0", "#f0f", "#0ff"];
    const start = performance.now();
    let serial = 0;
    const paint = () => {
      const ms = performance.now() - start;
      ctx.fillStyle = colors[Math.floor(ms / 1000) % colors.length];
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      // Eight top-edge blocks encode the frame identity independently of the
      // colour bands. Decoding them in both source and clip gives source PTS
      // evidence even if the recorder drops or combines paint ticks.
      for (let bit = 0; bit < 8; bit++) {
        ctx.fillStyle = (serial & (1 << bit)) !== 0 ? "#fff" : "#000";
        ctx.fillRect(bit * 12, 0, 12, 12);
      }
      serial++;
      ctx.fillStyle = "#fff";
      ctx.fillText(String(Math.round(ms)), 90, 80);
    };
    paint();
    const stream = canvas.captureStream(15);
    const recorder = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8" });
    const blobs: Array<{ data: Blob; mediaMs: number }> = [];
    let captureStart = 0;
    let captureStop = Infinity;
    recorder.ondataavailable = ({ data }) => {
      if (data.size) blobs.push({ data, mediaMs: Math.round(Math.min(performance.now(), captureStop) - captureStart) });
    };
    const stopped = new Promise<void>((resolve, reject) => {
      recorder.onstop = () => resolve();
      recorder.onerror = () => reject(new Error("Synthetic MediaRecorder failed"));
    });
    const timer = window.setInterval(paint, 60);
    try {
      captureStart = performance.now();
      recorder.start(500);
      await new Promise<void>((resolve) => window.setTimeout(resolve, 12_000));
      captureStop = performance.now();
      recorder.stop();
      await stopped;
      return Promise.all(blobs.map(async ({ data, mediaMs }) =>
        ({ bytes: Array.from(new Uint8Array(await data.arrayBuffer())), mediaMs })));
    } finally {
      window.clearInterval(timer);
      stream.getTracks().forEach((track) => track.stop());
    }
  });
  if (parts.length === 0) throw new Error("MediaRecorder produced no video data");
  for (const [index, part] of parts.entries()) {
    const response = await chunk(server, session, index + 1, Uint8Array.from(part.bytes), undefined, part.mediaMs);
    if (!response.ok) throw new Error(`Recorder fixture ingest: ${response.status} ${await response.text()}`);
    await response.body?.cancel();
  }
  for (const [index, mediaMs] of [3000, 6000, 9000, 11000].entries()) {
    await server.post(`/sessions/${session.id}/events`, {
      seq: index + 1, clientEventId: `recorder-next-${index}`, type: "next",
      labelOrdinal: index < 2 ? 1 : 2, repetitionIndex: index % 2 + 1, mediaMs, wallMs: mediaMs,
    }, { "X-NSL-Ingest": session.token });
  }
  await server.post(`/sessions/${session.id}/finish`);
  const samples = await until(async () => {
    const { samples } = await server.api(`/samples?sessionId=${session.id}`);
    const positives = samples.filter((sample: any) => sample.labelOrdinal > 0);
    return positives.length === 4 && positives.every((sample: any) => sample.state === "proposed")
      ? positives.sort((a: any, b: any) => a.labelOrdinal - b.labelOrdinal || a.repetitionIndex - b.repetitionIndex)
      : undefined;
  }, "four MediaRecorder proposals");
  return { id: session.id, samples };
}

export async function reviewFixture(
  server: Server, dir: string, importId: string, videoName = "review.webm", reconcile = true,
  { rejectedTail = false, visualMarker = false }: { rejectedTail?: boolean; visualMarker?: boolean } = {},
) {
  const session = await startRecording(server, importId);
  const path = join(dir, videoName);
  generateVideo(path, 24, true, visualMarker);
  const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
  const response = await chunk(server, session, 1, bytes, undefined, 24_000);
  if (!response.ok) throw new Error(`Fixture ingest: ${response.status} ${await response.text()}`);
  await response.body?.cancel();
  for (const [i, ms] of (visualMarker ? [4500, 7800, 13500, 18000] : [4500, 9000, 13500, 18000]).entries()) {
    await server.post(`/sessions/${session.id}/events`, {
      seq: i + 1, clientEventId: `synthetic-next-${i}`, type: "next",
      labelOrdinal: i < 2 ? 1 : 2, repetitionIndex: i % 2 + 1, mediaMs: ms, wallMs: 1,
    }, { "X-NSL-Ingest": session.token });
  }
  if (rejectedTail) {
    // The last accepted attempt ends at 18 s; a real error event protects [18, 20) in the synthetic tail.
    await server.post(`/sessions/${session.id}/events`, {
      seq: 5, clientEventId: "synthetic-rejected-tail", type: "error",
      labelOrdinal: 2, repetitionIndex: 2, mediaMs: 20_000, wallMs: 1,
    }, { "X-NSL-Ingest": session.token });
  }
  await server.post(`/sessions/${session.id}/finish`);
  await until(async () => {
    const { samples } = await server.api(`/samples?sessionId=${session.id}`);
    const positives = samples.filter((sample: any) => sample.labelOrdinal > 0);
    return positives.length === 4 && positives.every((sample: any) => sample.state === "proposed") ? positives : undefined;
  }, "four persisted proposals");
  if (reconcile) await server.post(`/sessions/${session.id}/repair-boundaries`);

  // Explicitly register synthetic features to test activity and slicing independently
  // of the optional MediaPipe models. This is the fixture's private database.
  const rel = `sessions/${session.id}/features/features-v1.jsonl`;
  const featuresPath = join(defaultVolume(dir), rel);
  mkdirSync(join(defaultVolume(dir), `sessions/${session.id}/features`), { recursive: true });
  const frames = Array.from({ length: 240 }, (_, index) => {
    const point = [{ x: (index % 13) / 13, y: 0.5, z: 0 }];
    return JSON.stringify({
      tMs: index * 100, hands: { left: point, right: point }, pose: point, face: point,
      coverage: { hands: 1, pose: 1, face: 1 },
    });
  }).join("\n") + "\n";
  writeFileSync(featuresPath, frames);
  const db = new Database(join(dir, process.env.QA_USE_START === "1" ? "nsl.db" : "synthetic.sqlite"), {
    readwrite: true, create: false,
  });
  try {
    db.exec("PRAGMA busy_timeout=3000");
    db.run(
      "INSERT INTO media_assets(id,session_id,kind,relpath,bytes,sha256,format,created_at_ms) VALUES(?,?,?,?,?,?,?,?)",
      [crypto.randomUUID(), session.id, "features", rel, statSync(featuresPath).size,
        new Bun.CryptoHasher("sha256").update(frames).digest("hex"), "jsonl", Date.now()],
    );
  } finally {
    db.close();
  }
  return session.id;
}

/**
 * Synthetic reproduction of the initial Review render: a ~48 s source with
 * Hello Rep 1/2 and House Rep 1/2 intervals sharing endpoints.
 */
export async function initialRenderFixture(server: Server, dir: string) {
  const content = `sign_id,label_ne,label_en,repetitions\nHELLO,नमस्ते,Hello,2\nHOUSE,घर,House,2\n`;
  const form = new FormData();
  form.append("file", new Blob([content]), "synthetic-initial-render.csv");
  const imported = await server.api("/vocabulary/imports", { method: "POST", body: form });
  await server.api("/collection/config", json("PUT", { importId: imported.id }));
  const session = await startRecording(server, imported.id);
  const path = join(dir, "initial-render.webm");
  generateVideo(path, 48);
  const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
  const response = await chunk(server, session, 1, bytes, undefined, 48_000);
  if (!response.ok) throw new Error(`Initial-render fixture ingest: ${response.status} ${await response.text()}`);
  await response.body?.cancel();
  const events = [
    { seq: 1, clientEventId: "initial-start", type: "label_dismissed", labelOrdinal: 1, mediaMs: 1996, wallMs: 1 },
    { seq: 2, clientEventId: "initial-hello-1", type: "next", labelOrdinal: 1, repetitionIndex: 1, mediaMs: 4693, wallMs: 1 },
    { seq: 3, clientEventId: "initial-hello-2", type: "next", labelOrdinal: 1, repetitionIndex: 2, mediaMs: 8815, wallMs: 1 },
    { seq: 4, clientEventId: "initial-house-1", type: "next", labelOrdinal: 2, repetitionIndex: 1, mediaMs: 13165, wallMs: 1 },
    { seq: 5, clientEventId: "initial-house-2", type: "next", labelOrdinal: 2, repetitionIndex: 2, mediaMs: 17000, wallMs: 1 },
  ];
  for (const event of events) {
    await server.post(`/sessions/${session.id}/events`, {
      seq: event.seq, clientEventId: event.clientEventId, type: event.type,
      labelOrdinal: event.labelOrdinal,
      ...(event.repetitionIndex ? { repetitionIndex: event.repetitionIndex } : {}),
      mediaMs: event.mediaMs, wallMs: event.wallMs,
    }, { "X-NSL-Ingest": session.token });
  }
  await server.post(`/sessions/${session.id}/finish`);
  await until(async () => {
    const { samples } = await server.api(`/samples?sessionId=${session.id}`);
    const positives = samples.filter((sample: any) => sample.labelOrdinal > 0);
    return positives.length === 4 && positives.every((sample: any) => sample.state === "proposed") ? positives : undefined;
  }, "four initial-render proposals");
  await server.post(`/sessions/${session.id}/repair-boundaries`);
  return session.id;
}

/**
 * Synthetic reproduction of the 48,128 ms Review Editor recording:
 * persisted boundary-v1 proposals are [193,4693), [4693,8815),
 * [8815,13165), [17193,21019), while event-derived trusted windows start at
 * 1916, 4694, 10311 and 18779 ms (raw attempt starts 0, 4693, 8815, 17193).
 * The editor's local initial draft must resolve each nonempty intersection
 * without changing these saved bounds.
 */
export async function reproduction48128Fixture(server: Server, dir: string) {
  const content = `sign_id,label_ne,label_en,repetitions\nHELLO,नमस्ते,Hello,2\nHOUSE,घर,House,1\nWATER,पानी,Water,1\n`;
  const form = new FormData();
  form.append("file", new Blob([content]), "synthetic-reproduction-48128.csv");
  const imported = await server.api("/vocabulary/imports", { method: "POST", body: form });
  await server.api("/collection/config", json("PUT", { importId: imported.id }));
  const session = await startRecording(server, imported.id);
  const settings = await server.api("/settings");
  await server.api("/settings", json("PUT", { ...settings, autoProvisional: false }));
  const path = join(dir, "reproduction-48128.webm");
  generateExactVideo(path, 48_128, true);
  const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
  const response = await chunk(server, session, 1, bytes, undefined, 48_128);
  if (!response.ok) throw new Error(`48128 fixture ingest: ${response.status} ${await response.text()}`);
  await response.body?.cancel();
  const events = [
    { seq: 1, clientEventId: "repro-48128-dismiss-hello", type: "label_dismissed", labelOrdinal: 1, mediaMs: 1916 },
    { seq: 2, clientEventId: "repro-48128-hello-1", type: "next", labelOrdinal: 1, repetitionIndex: 1, mediaMs: 4693 },
    { seq: 3, clientEventId: "repro-48128-rep-done-hello-1", type: "repetition_done", labelOrdinal: 1, repetitionIndex: 1, mediaMs: 4694 },
    { seq: 4, clientEventId: "repro-48128-hello-2", type: "next", labelOrdinal: 1, repetitionIndex: 2, mediaMs: 8815 },
    { seq: 5, clientEventId: "repro-48128-dismiss-house", type: "label_dismissed", labelOrdinal: 2, mediaMs: 10311 },
    { seq: 6, clientEventId: "repro-48128-house-1", type: "next", labelOrdinal: 2, repetitionIndex: 1, mediaMs: 13165 },
    { seq: 7, clientEventId: "repro-48128-rejected-house", type: "error", labelOrdinal: 2, mediaMs: 17193 },
    { seq: 8, clientEventId: "repro-48128-dismiss-water", type: "label_dismissed", labelOrdinal: 3, mediaMs: 18779 },
    { seq: 9, clientEventId: "repro-48128-water-1", type: "next", labelOrdinal: 3, repetitionIndex: 1, mediaMs: 21019 },
  ];
  for (const event of events) {
    await server.post(`/sessions/${session.id}/events`, {
      seq: event.seq, clientEventId: event.clientEventId, type: event.type,
      labelOrdinal: event.labelOrdinal,
      ...(event.repetitionIndex ? { repetitionIndex: event.repetitionIndex } : {}),
      mediaMs: event.mediaMs, wallMs: 1,
    }, { "X-NSL-Ingest": session.token });
  }
  await server.post(`/sessions/${session.id}/finish`);
  await until(async () => {
    const detail = await server.api(`/sessions/${session.id}`);
    return detail.state === "completed" && detail.durationMs === 48_128 ? detail : undefined;
  }, "exact 48128 ms completed session");
  const { samples } = await server.api(`/samples?sessionId=${session.id}`);
  const positives = samples
    .filter((sample: any) => sample.labelOrdinal > 0)
    .sort((a: any, b: any) => a.labelOrdinal - b.labelOrdinal || a.repetitionIndex - b.repetitionIndex);
  const seeded = [
    { ordinal: 1, repetition: 1, start: 193, end: 4693, attemptStart: 0, attemptEnd: 4693 },
    { ordinal: 1, repetition: 2, start: 4693, end: 8815, attemptStart: 4693, attemptEnd: 8815 },
    { ordinal: 2, repetition: 1, start: 8815, end: 13165, attemptStart: 8815, attemptEnd: 13165 },
    { ordinal: 3, repetition: 1, start: 17193, end: 21019, attemptStart: 17193, attemptEnd: 21019 },
  ];
  if (positives.length !== seeded.length) {
    throw new Error(`48128 fixture expected ${seeded.length} positive samples, got ${positives.length}`);
  }
  const db = new Database(join(dir, process.env.QA_USE_START === "1" ? "nsl.db" : "synthetic.sqlite"), {
    readwrite: true, create: false,
  });
  try {
    db.exec("PRAGMA busy_timeout=3000");
    const now = Date.now();
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const target of seeded) {
        const row = positives.find((sample: any) =>
          sample.labelOrdinal === target.ordinal && sample.repetitionIndex === target.repetition);
        if (!row) throw new Error(`48128 fixture missing sample ${target.ordinal}:${target.repetition}`);
        db.run(
          `UPDATE samples SET state='proposed', start_ms=?, end_ms=?, start_source='proposal', end_source='proposal',
             auto_start_ms=?, auto_end_ms=?, attempt_start_ms=?, attempt_end_ms=?,
             confidence=0.8, uncertainty_ms=200, negative_class='', edit_source='automatic',
             algorithm_version='boundary-v1', version=2, updated_at_ms=? WHERE id=?`,
          [target.start, target.end, target.start, target.end,
            target.attemptStart, target.attemptEnd, now, row.id],
        );
        db.run("DELETE FROM sample_versions WHERE sample_id=? AND version>1", [row.id]);
        db.run(
          `INSERT INTO sample_versions(id, sample_id, version, start_ms, end_ms, state, negative_class, note, source, confidence, created_at_ms)
           VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
          [`svs_${crypto.randomUUID()}`, row.id, 2, target.start, target.end, "proposed", "",
            "automatic proposal; review required", "proposal", 0.8, now],
        );
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
  return session.id;
}

/**
 * Synthetic 24 s marker source whose final accepted attempt ends exactly at the
 * source duration, so the last sample can exercise source-end stopping/looping.
 */
export async function sourceEndFixture(server: Server, dir: string, importId: string) {
  const session = await startRecording(server, importId);
  const settings = await server.api("/settings");
  await server.api("/settings", json("PUT", { ...settings, autoProvisional: false }));
  const path = join(dir, "source-end-marker.webm");
  generateExactVideo(path, 24_000, true);
  const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
  const response = await chunk(server, session, 1, bytes, undefined, 24_000);
  if (!response.ok) throw new Error(`Source-end fixture ingest: ${response.status} ${await response.text()}`);
  await response.body?.cancel();
  const events = [
    { seq: 1, clientEventId: "src-end-dismiss-1", type: "label_dismissed", labelOrdinal: 1, mediaMs: 500 },
    { seq: 2, clientEventId: "src-end-next-1", type: "next", labelOrdinal: 1, repetitionIndex: 1, mediaMs: 6000 },
    { seq: 3, clientEventId: "src-end-dismiss-2", type: "label_dismissed", labelOrdinal: 1, mediaMs: 6100 },
    { seq: 4, clientEventId: "src-end-next-2", type: "next", labelOrdinal: 1, repetitionIndex: 2, mediaMs: 12000 },
    { seq: 5, clientEventId: "src-end-dismiss-3", type: "label_dismissed", labelOrdinal: 2, mediaMs: 12100 },
    { seq: 6, clientEventId: "src-end-next-3", type: "next", labelOrdinal: 2, repetitionIndex: 1, mediaMs: 18000 },
    { seq: 7, clientEventId: "src-end-dismiss-4", type: "label_dismissed", labelOrdinal: 2, mediaMs: 18100 },
    { seq: 8, clientEventId: "src-end-next-4", type: "next", labelOrdinal: 2, repetitionIndex: 2, mediaMs: 24000 },
  ];
  for (const event of events) {
    await server.post(`/sessions/${session.id}/events`, {
      seq: event.seq, clientEventId: event.clientEventId, type: event.type,
      labelOrdinal: event.labelOrdinal,
      ...(event.repetitionIndex ? { repetitionIndex: event.repetitionIndex } : {}),
      mediaMs: event.mediaMs, wallMs: 1,
    }, { "X-NSL-Ingest": session.token });
  }
  await server.post(`/sessions/${session.id}/finish`);
  await until(async () => {
    const detail = await server.api(`/sessions/${session.id}`);
    return detail.state === "completed" && detail.durationMs === 24_000 ? detail : undefined;
  }, "exact 24000 ms completed session");
  await server.post(`/sessions/${session.id}/repair-boundaries`);
  await until(async () => {
    const { samples } = await server.api(`/samples?sessionId=${session.id}`);
    const positives = samples
      .filter((sample: any) => sample.labelOrdinal > 0)
      .sort((a: any, b: any) => a.labelOrdinal - b.labelOrdinal || a.repetitionIndex - b.repetitionIndex);
    const last = positives.at(-1);
    return positives.length === 4 && positives.every((sample: any) => sample.state === "proposed") &&
      last?.startMs === 18100 && last?.endMs === 24000 && last?.editWindowEndMs === 24000
      ? positives : undefined;
  }, "source-end proposals");
  return session.id;
}

/** Test-only seed for a disjoint saved interval in the fixture's private DB. */
export function seedSyntheticStoredBounds(
  dir: string,
  sampleId: string,
  bounds: { startMs: number; endMs: number },
) {
  const db = new Database(join(dir, process.env.QA_USE_START === "1" ? "nsl.db" : "synthetic.sqlite"), {
    readwrite: true, create: false,
  });
  try {
    db.exec("PRAGMA busy_timeout=3000");
    db.run(
      `UPDATE samples SET start_ms=?, end_ms=?, auto_start_ms=?, auto_end_ms=?, updated_at_ms=? WHERE id=?`,
      [bounds.startMs, bounds.endMs, bounds.startMs, bounds.endMs, Date.now(), sampleId],
    );
  } finally {
    db.close();
  }
}
