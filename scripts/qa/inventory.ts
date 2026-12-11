import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { mkdirSync, readdirSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { artifacts, defaultVolume, json, reviewFixture, sandbox, until, vocabulary } from "./fixture";

const inventorySize = 10_000;
const exportSize = 1000;
const box = await sandbox();
try {
  const disk = statfsSync(box.dir);
  assert(disk.bavail * disk.bsize >= 1024 ** 3, "Need 1 GiB available before running inventory QA");
  let server = await box.start();
  try {
    const importId = await vocabulary(server);
    const id = await reviewFixture(server, box.dir, importId);
    const other = await reviewFixture(server, box.dir, importId, "review-other.webm");
    const apiSamples = (await server.api(`/samples?sessionId=${id}`)).samples.filter((sample: any) => sample.labelOrdinal > 0);
    for (const sample of apiSamples) {
      await server.api(`/samples/${sample.id}`, json("PATCH", { expectedVersion: sample.version, state: "reviewed" }));
    }
    const processingStart = performance.now();
    assert.equal((await server.post(`/sessions/${id}/process`, { scope: "approved" })).queued, 4);
    await until(async () => {
      const summary = await server.api(`/sessions/${id}/processing-summary`);
      return summary.ready === 4 || undefined;
    }, "four sequential clip + landmark processing items");
    const processMs = performance.now() - processingStart;
    const requests = new Map<string, number[]>();
    const timed = async (label: string, path: string) => {
      const start = performance.now();
      const res = await server.request(path);
      assert(res.ok, `${path}: ${res.status}`);
      const bytes = await res.arrayBuffer();
      const latencies = requests.get(label) ?? [];
      latencies.push(performance.now() - start);
      requests.set(label, latencies);
      return { bytes, json: () => JSON.parse(new TextDecoder().decode(bytes)) };
    };
    await until(async () => {
      const res = await timed("thumbnail status", `/sessions/${id}/thumbs?count=20`);
      return res.json().tiles?.length ? true : undefined;
    }, "20 thumbnail tiles");
    const { tiles } = (await timed("thumbnail status", `/sessions/${id}/thumbs?count=20`)).json();
    for (const tile of tiles) {
      assert((await timed("thumbnail bytes", tile.url.replace(/^\/api\/v1/, ""))).bytes.byteLength > 0);
    }
    for (let i = 0; i < 40; i++) {
      const session = i % 2 === 0 ? id : other;
      await timed("session switching", `/sessions/${session}`);
      await timed("sample selection", `/samples/${apiSamples[i % 4].id}`);
      const { points } = (await timed("activity (cold + cached)", `/sessions/${session}/activity?from=0&to=24000&buckets=240`)).json();
      assert(points.length > 0);
    }

    // Metadata-only scale fixture: preserve real session ownership and insert
    // non-overlapping landmark-only candidates in a synthetic one-hour timeline.
    // The registered file is intentionally reused to measure export copying
    // and manifest creation; this workload is not a landmark quality check.
    const rel = `sessions/${other}/landmarks/qa-shared-v1.jsonl`;
    mkdirSync(join(defaultVolume(box.dir), `sessions/${other}/landmarks`), { recursive: true });
    const frames = Array.from({ length: 3 }, (_, i) => JSON.stringify({ tMs: i * 100, hands: {} })).join("\n") + "\n";
    writeFileSync(join(defaultVolume(box.dir), rel), frames);
    const hash = new Bun.CryptoHasher("sha256").update(frames).digest("hex");
    const db = new Database(box.db, { readwrite: true, create: false });
    try {
      db.exec("PRAGMA busy_timeout=3000");
      const sample = db.prepare(`INSERT INTO samples
        (id,session_id,label_ordinal,repetition_index,state,start_ms,end_ms,processing_state,created_at_ms,updated_at_ms)
        VALUES(?,?,1,?,?,?,?,?,?,?)`);
      const asset = db.prepare(`INSERT INTO media_assets
        (id,session_id,sample_id,kind,relpath,bytes,sha256,format,created_at_ms)
        VALUES(?,?,?,'landmarks',?,?,?,'jsonl',?)`);
      const event = db.prepare(`INSERT INTO events
        (id,session_id,seq,client_event_id,type,client_media_ms,client_wall_ms,server_received_ms)
        VALUES(?,?,?,?,'error',?,?,?)`);
      const now = Date.now();
      db.transaction(() => {
        for (let i = 0; i < inventorySize; i++) {
          const key = `qa-scale-${i.toString().padStart(6, "0")}`;
          const start = 24_000 + i * 350;
          sample.run(key, other, i + 10, i < exportSize ? "reviewed" : "proposed", start, start + 300,
            i < exportSize ? "ready" : "not_processed", now, now);
          if (i < exportSize) asset.run(`qa-landmarks-${key}`, other, key, rel, Buffer.byteLength(frames), hash, now);
          event.run(`qa-event-${key}`, other, i + 10, `qa-client-${key}`, start, now, now);
        }
      })();
    } finally {
      db.close();
    }
    for (let i = 0; i < 10; i++) {
      const load = await timed("10k timeline events", `/sessions/${other}/timeline`);
      assert.equal(load.json().events.length, inventorySize + 4);
      const view = await timed("inventory (positive/sign, first page)", "/explorer?category=positive&group=sign&limit=50");
      assert(view.json().items.length > 0);
    }
    const exportStart = performance.now();
    const requested = await server.post("/exports", {
      name: "Synthetic scale export", filters: { format: "landmarks", sessionIds: [other] },
    });
    const exported = await until(async () => {
      const current = await server.api(`/exports/${requested.id}`);
      return current.state === "succeeded" ? current : undefined;
    }, "1000 registered landmark files exported", 60_000);
    const exportMs = performance.now() - exportStart;
    assert.equal(exported.sampleCount, exportSize);
    const manifest = await server.api(`/exports/${requested.id}/manifest`);
    assert.equal(manifest.clips.length, exportSize);
    assert.equal(new Set(manifest.clips.map((clip: any) => clip.landmarkPath)).size, exportSize);
    assert(manifest.clips.every((clip: any) => clip.landmarkSha256 === hash));
    let interruptedExport: { partialFiles: number; published: boolean; state: string; jobState: string } | undefined;
    if (process.argv.includes("--interrupt-export")) {
      const requested = await server.post("/exports", {
        name: "Synthetic interrupted export", filters: { format: "landmarks", sessionIds: [other] },
      });
      const volume = defaultVolume(box.dir);
      const exports = join(volume, "exports");
      const output = await until(() => {
        const directory = readdirSync(exports).find((name) => name === `.pending-${requested.id}`);
        if (!directory) return;
        const files = join(exports, directory, "landmarks");
        try {
          return readdirSync(files).length > 0 ? files : undefined;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }, "partially copied export files", 15_000);
      await server.stop("SIGKILL");
      const partialFiles = readdirSync(output).length;
      assert(partialFiles > 0 && partialFiles < exportSize, "Interruption missed the copy window");
      server = await box.start();
      const response = await server.request(`/exports/${requested.id}/manifest`);
      if (response.status === 200) {
        const body = await response.json();
        assert.equal(body.clips.length, exportSize, "A published export must be complete");
      } else {
        assert.equal(response.status, 409, "Incomplete manifest must remain unavailable");
        await response.body?.cancel();
      }
      const entry = await until(async () => {
        const value = await server.api(`/exports/${requested.id}`);
        return value.state === "succeeded" ? value : undefined;
      }, "interrupted export rebuilt and published", 60_000);
      const jobState = await until(() => {
        const db = new Database(box.db, { readonly: true });
        try {
          const job = db.query<{ state: string }, [string]>("SELECT state FROM jobs WHERE unique_key=?").get(`export:${requested.id}`);
          return job?.state === "succeeded" ? job.state : undefined;
        } finally {
          db.close();
        }
      }, "interrupted job no longer running");
      assert.equal(entry.sampleCount, exportSize);
      assert(!readdirSync(exports).includes(`.pending-${requested.id}`), "Abandoned staging directory was removed");
      interruptedExport = { partialFiles, published: true, state: entry.state, jobState };
    }
    const latencyMs = Object.fromEntries([...requests].map(([name, samples]) => {
      const sorted = [...samples].sort((a, b) => a - b);
      return [name, { n: sorted.length, p50: sorted[Math.ceil(sorted.length * .5) - 1], p95: sorted[Math.ceil(sorted.length * .95) - 1], max: sorted.at(-1) }];
    }));
    const results = {
      inventorySize, exportSize, processMs, exportMs, exportFilesPerSecond: exportSize / (exportMs / 1000),
      landmarkPayloadBytes: exportSize * Buffer.byteLength(frames), latencyMs, interruptedExport,
    };
    await Bun.write(join(artifacts, "inventory.json"), JSON.stringify(results, null, 2));
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await server.stop();
  }
} finally {
  box.clean();
}
