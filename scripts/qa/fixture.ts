import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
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
      return { address, request, api, post, stop, pid: proc.pid };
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

export function chunk(server: Server, { id, token }: { id: string; token: string }, seq: number, body: Uint8Array<ArrayBuffer>, hash?: string) {
  const sha = hash ?? new Bun.CryptoHasher("sha256").update(body).digest("hex");
  return server.request(`/sessions/${id}/chunks?seq=${seq}&sha256=${sha}&mediaMs=0&wallMs=1`, {
    method: "POST", headers: { "X-NSL-Ingest": token, "Content-Type": "application/octet-stream" }, body,
  });
}

export async function reviewFixture(
  server: Server, dir: string, importId: string, videoName = "review.webm", reconcile = true,
  { rejectedTail = false, visualMarker = false }: { rejectedTail?: boolean; visualMarker?: boolean } = {},
) {
  const session = await startRecording(server, importId);
  const path = join(dir, videoName);
  generateVideo(path, 24, true, visualMarker);
  const bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
  const response = await chunk(server, session, 1, bytes);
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
