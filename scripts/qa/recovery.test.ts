import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, mkdirSync, readdirSync, renameSync, unlinkSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { chunk, defaultVolume, generateVideo, json, reviewFixture, sandbox, startRecording, until, vocabulary, type Server } from "./fixture";

async function isolated(run: (box: Awaited<ReturnType<typeof sandbox>>, start: () => Promise<Server>) => Promise<void>) {
  const box = await sandbox();
  const servers: Server[] = [];
  try {
    await run(box, async () => {
      const server = await box.start();
      servers.push(server);
      return server;
    });
  } finally {
    try {
      for (const server of servers.reverse()) await server.stop();
    } finally {
      box.clean();
    }
  }
}

test("loopback API accepts its own browser origin and rejects an unrelated origin", async () => {
  await isolated(async (_box, start) => {
    const server = await start();
    expect(new URL(server.address).hostname).toBe("127.0.0.1");
    const local = await server.request("/health", { headers: { Origin: server.address } });
    expect(local.status).toBe(200);
    expect(local.headers.get("Access-Control-Allow-Origin")).toBe(server.address);
    expect(local.headers.get("X-Content-Type-Options")).toBe("nosniff");
    await local.body?.cancel();
    const foreign = await server.request("/health", { headers: { Origin: "https://qa-example.invalid" } });
    expect(foreign.status).toBe(403);
    expect(foreign.headers.has("Access-Control-Allow-Origin")).toBe(false);
    await foreign.body?.cancel();
  });
}, 30_000);

test("invalid checksums, out-of-order uploads and duplicates leave one durable chunk", async () => {
  await isolated(async (_box, start) => {
    const server = await start();
    const session = await startRecording(server, await vocabulary(server));
    const bytes = new TextEncoder().encode("Synthetic bytes for chunk error handling");
    for (const [seq, hash, status] of [
      [2, undefined, 422], [1, "0".repeat(64), 400], [1, undefined, 201], [1, undefined, 200],
    ] as const) {
      const response = await chunk(server, session, seq, bytes, hash);
      expect(response.status, await response.clone().text()).toBe(status);
      if (status === 200 || status === 201) {
        expect(await response.json()).toMatchObject({ seq: 1, bytes: bytes.length, durable: true, duplicate: status === 200 });
      } else {
        await response.body?.cancel();
      }
    }
    const timeline = await server.api(`/sessions/${session.id}/timeline`);
    expect(timeline.chunks.map((item: any) => item.seq)).toEqual([1]);
  });
}, 30_000);

test("hard restart drops a missing registered tail, preserves the durable prefix and can finalize it", async () => {
  await isolated(async (box, start) => {
    let server = await start();
    const session = await startRecording(server, await vocabulary(server));
    const video = join(box.dir, "restart.webm");
    generateVideo(video, 4);
    const bytes = new Uint8Array(await Bun.file(video).arrayBuffer());
    for (const [index, payload] of [bytes, new TextEncoder().encode("Synthetic tail to remove")].entries()) {
      // The retained first chunk is the complete four-second generated video;
      // the second is a corrupt tail, not additional captured media.
      const ack = await chunk(server, session, index + 1, payload, undefined, 4_000);
      expect(ack.status).toBe(201);
      expect((await ack.json()).durable).toBe(true);
    }
    const before = await server.api(`/sessions/${session.id}/timeline`);
    await server.stop("SIGKILL");
    unlinkSync(join(defaultVolume(box.dir), before.chunks[1].relpath));
    server = await start();
    expect((await server.api(`/sessions/${session.id}`)).state).toBe("interrupted");
    const after = await server.api(`/sessions/${session.id}/timeline`);
    expect(after.chunks).toEqual([before.chunks[0]]);
    await server.post(`/sessions/${session.id}/finish`);
    await until(async () => (await server.api(`/sessions/${session.id}`)).state === "completed" || undefined, "finalized recovered prefix");
    const source = await server.request(`/sessions/${session.id}/source`);
    expect(source.status).toBe(200);
    expect((await source.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });
}, 40_000);

test("synthetic unavailable storage returns an explicit failure and leaves no durable chunk", async () => {
  await isolated(async (box, start) => {
    const server = await start();
    const importId = await vocabulary(server);
    const volumePath = join(box.dir, "mock-volume");
    mkdirSync(volumePath);
    const volume = await server.post("/volumes", { label: "Synthetic removable volume", rootPath: volumePath });
    const participant = await server.post("/participants", {});
    await server.post(`/participants/${participant.id}/consents`, {
      version: "qa", scopeTraining: true, scopeRetention: true,
    });
    const { id } = await server.post("/sessions", { participantId: participant.id, vocabularyImportId: importId, volumeId: volume.id });
    const { ingestToken: token } = await server.post(`/sessions/${id}/start`);
    renameSync(volumePath, join(box.dir, "offline-volume"));
    // A file in place of the mount cannot be mistaken for a writable directory.
    await Bun.write(volumePath, "Synthetic offline mount");
    const response = await chunk(server, { id, token }, 1, new TextEncoder().encode("synthetic"));
    expect(response.status).toBe(503);
    expect((await response.json()).error.code).toBe("storage_unavailable");
    expect((await server.api(`/sessions/${id}/timeline`)).chunks).toEqual([]);
  });
}, 30_000);

test("missing registered source prevents processing; restoring it permits retry without temporary files", async () => {
  await isolated(async (box, start) => {
    const server = await start();
    const id = await reviewFixture(server, box.dir, await vocabulary(server));
    const { samples } = await server.api(`/samples?sessionId=${id}`);
    const sample = samples[0];
    const path = `/samples/${sample.id}`;
    await server.api(path, json("PATCH", { state: "reviewed", expectedVersion: sample.version }));
    const source = join(defaultVolume(box.dir), "sessions", id, "source", "source.webm");
    const backup = join(box.dir, "mock-unavailable-source.webm");
    renameSync(source, backup);
    const missing = await server.request(`/sessions/${id}/source`);
    expect(missing.status).toBe(404);
    await missing.body?.cancel();
    const process = () => server.post(`/sessions/${id}/process`, { scope: "approved" });
    expect((await process()).queued).toBe(1);
    await until(async () => {
      const { jobs } = await server.api("/jobs");
      return jobs.find((job: any) => job.kind === "export_sample_clip" && job.state === "failed");
    }, "failed job after retries", 25_000);
    expect((await server.api(path)).processingState).toBe("failed");
    renameSync(backup, source);
    expect((await process()).queued).toBe(1);
    await until(async () => (await server.api(path)).processingState === "ready" || undefined, "ready after retry");
    expect(readdirSync(join(defaultVolume(box.dir), "sessions", id), { recursive: true }).some((file) => file.toString().endsWith(".part"))).toBe(false);
  });
}, 45_000);

test("restart reclaims both fresh and expired leases from the dead worker", async () => {
  await isolated(async (box, start) => {
    const first = await start();
    const id = await reviewFixture(first, box.dir, await vocabulary(first));
    await first.stop();
    const db = new Database(box.db, { readwrite: true, create: false });
    try {
      const now = Date.now();
      for (const [job, lease] of [["qa-expired", now - 1], ["qa-fresh", now + 120_000]] as const) {
        db.run(`INSERT INTO jobs(id,kind,payload_json,unique_key,state,attempts,max_attempts,run_after_ms,lease_owner,lease_expires_at_ms,created_at_ms,updated_at_ms)
          VALUES(?,?,?,?,'running',1,3,?,'worker-1',?,?,?)`,
        [job, "propose_boundaries", JSON.stringify({ sessionId: id }), job, now, lease, now, now]);
      }
    } finally {
      db.close();
    }
    const next = await start();
    const jobs = async () => (await next.api("/jobs")).jobs;
    await until(async () => (await jobs()).find((job: any) => job.id === "qa-expired" && job.state === "succeeded"), "expired job reclaimed");
    await until(async () => (await jobs()).find((job: any) => job.id === "qa-fresh" && job.state === "succeeded"), "fresh dead-worker lease reclaimed");
  });
}, 30_000);

test("bulk redo restores edited boundaries without restoring approval", async () => {
  await isolated(async (box, start) => {
    const server = await start();
    const id = await reviewFixture(server, box.dir, await vocabulary(server));
    const { samples } = await server.api(`/samples?sessionId=${id}`);
    const sample = samples[0];
    const path = `/samples/${sample.id}`;
    await server.api(path, json("PATCH", { state: "reviewed", expectedVersion: sample.version }));
    const trim = { selectedIds: [sample.id], startOffsetMs: 120, endOffsetMs: 150, includeApproved: true };
    const preview = await server.post(`/sessions/${id}/bulk-trim`, { ...trim, preview: true });
    expect(preview.affected).toHaveLength(1);
    await server.post(`/sessions/${id}/bulk-trim`, {
      startOffsetMs: trim.startOffsetMs,
      endOffsetMs: trim.endOffsetMs,
      includeApproved: trim.includeApproved,
      includeEdited: false,
      policy: preview.policy,
      token: preview.token,
      preview: false,
      scope: preview.scope,
      entries: preview.affected.map(({ id, version, startMs, endMs }: {
        id: string; version: number; startMs: number; endMs: number;
      }) => ({ id, version, startMs, endMs })),
    });
    expect(await server.api(path)).toMatchObject({ state: "proposed", startMs: sample.autoStartMs + 120 });
    await server.post(`/sessions/${id}/undo`);
    expect(await server.api(path)).toMatchObject({ state: "reviewed", startMs: sample.startMs, endMs: sample.endMs });
    await server.post(`/sessions/${id}/redo`);
    expect(await server.api(path)).toMatchObject({ state: "proposed", startMs: sample.autoStartMs + 120, endMs: sample.autoEndMs - 150 });
    expect((await server.post(`/sessions/${id}/process`, { scope: "selected", sampleIds: [sample.id] })).queued).toBe(0);
  });
}, 30_000);

test("fresh positive proposals include comparison and attempt bounds before repair", async () => {
  await isolated(async (box, start) => {
    const server = await start();
    const id = await reviewFixture(server, box.dir, await vocabulary(server), "unrepaired.webm", false);
    const list = async () => (await server.api(`/samples?sessionId=${id}`)).samples;
    const positives = (await list()).filter((sample: any) => sample.labelOrdinal > 0);
    expect(positives).toHaveLength(4);
    expect(positives.every((sample: any) => sample.autoStartMs === sample.startMs && sample.autoEndMs === sample.endMs &&
      sample.attemptStartMs != null && sample.attemptStartMs <= sample.startMs &&
      sample.attemptEndMs >= sample.endMs)).toBe(true);
  });
}, 30_000);

test("reconciliation preserves a manually trimmed and approved interval", async () => {
  await isolated(async (box, start) => {
    const server = await start();
    const id = await reviewFixture(server, box.dir, await vocabulary(server));
    const sample = (await server.api(`/samples?sessionId=${id}`)).samples[0];
    const path = `/samples/${sample.id}`;
    const trimmed = await server.api(path, json("PATCH", {
      expectedVersion: sample.version, startMs: sample.startMs + 200, endMs: sample.endMs - 200,
    }));
    const approved = await server.api(path, json("PATCH", { expectedVersion: trimmed.version, state: "reviewed" }));
    expect(approved.state).toBe("reviewed");
    await server.post(`/sessions/${id}/repair-boundaries`);
    expect(await server.api(path)).toMatchObject({
      state: "reviewed", startMs: trimmed.startMs, endMs: trimmed.endMs, version: approved.version,
    });
  });
}, 30_000);

test("changing a reviewed negative's class requires approval through edit and redo", async () => {
  await isolated(async (box, start) => {
    const server = await start();
    const id = await reviewFixture(server, box.dir, await vocabulary(server));
    const negative = await server.post(`/sessions/${id}/negatives`, {
      startMs: 20_000, endMs: 22_000, negativeClass: "transition",
    });
    const path = `/samples/${negative.id}`;
    const approved = await server.api(path, json("PATCH", { state: "reviewed", expectedVersion: negative.version }));
    expect(approved.state).toBe("reviewed");
    const changed = await server.api(path, json("PATCH", { negativeClass: "idle", expectedVersion: approved.version }));
    expect(changed.version).toBe(approved.version + 1);
    expect(await server.api(path)).toMatchObject({ negativeClass: "idle", state: "proposed" });
    await server.post(`/sessions/${id}/undo`);
    expect(await server.api(path)).toMatchObject({ negativeClass: "transition", state: "reviewed" });
    await server.post(`/sessions/${id}/redo`);
    const redone = await server.api(path);
    expect(redone).toMatchObject({ negativeClass: "idle", state: "proposed" });
    const process = () => server.post(`/sessions/${id}/process`, { scope: "selected", sampleIds: [negative.id], includeNegative: true });
    expect((await process()).queued).toBe(0);
    await server.api(path, json("PATCH", { state: "reviewed", expectedVersion: redone.version }));
    expect((await process()).queued).toBe(1);
  });
}, 30_000);

test("export to a separate synthetic volume uses ready assets from their source volume", async () => {
  await isolated(async (box, start) => {
    const server = await start();
    const id = await reviewFixture(server, box.dir, await vocabulary(server));
    const { samples } = await server.api(`/samples?sessionId=${id}`);
    const sample = samples[0];
    await server.api(`/samples/${sample.id}`, json("PATCH", { state: "reviewed", expectedVersion: sample.version }));
    expect((await server.post(`/sessions/${id}/process`, { scope: "approved" })).queued).toBe(1);
    await until(async () => (await server.api(`/samples/${sample.id}`)).processingState === "ready" || undefined, "current processed asset");
    const volumePath = join(box.dir, "separate-export-volume");
    mkdirSync(volumePath);
    const volume = await server.post("/volumes", { label: "Synthetic export destination", rootPath: volumePath });
    const entry = await server.post("/exports", { name: "Cross-volume QA", volumeId: volume.id, filters: { format: "videos" } });
    const destination = await until(async () => {
      const current = await server.api(`/exports/${entry.id}`);
      return current.state === "succeeded" ? current : undefined;
    }, "copy to separate volume");
    expect(destination.sampleCount).toBe(1);
    expect(await server.post(`/exports/${entry.id}/validate`)).toMatchObject({ valid: true, checked: 1 });
    const control = await server.post("/exports", { name: "Same-volume QA", filters: { format: "videos" } });
    const exported = await until(async () => {
      const current = await server.api(`/exports/${control.id}`);
      return current.state === "succeeded" ? current : undefined;
    }, "same-volume export");
    expect(exported.sampleCount).toBe(1);
  });
}, 40_000);

test("a replaced processed clip with the same duration cannot be exported", async () => {
  await isolated(async (box, start) => {
    const server = await start();
    const id = await reviewFixture(server, box.dir, await vocabulary(server));
    const samples = (await server.api(`/samples?sessionId=${id}`)).samples
      .sort((a: any, b: any) => a.startMs - b.startMs);
    const [first, second] = [samples[0], samples[2]];
    const get = (sample: any) => server.api(`/samples/${sample.id}`);
    for (const sample of [first, second]) {
      await server.api(`/samples/${sample.id}`, json("PATCH", { state: "reviewed", expectedVersion: sample.version }));
    }
    expect((await server.post(`/sessions/${id}/process`, { scope: "approved" })).queued).toBe(2);
    const assets = await until(async () => {
      const rows = await Promise.all([get(first), get(second)]);
      return rows.every((row) => row.processingState === "ready" && row.clipPath) ? rows : undefined;
    }, "two distinct approved clips with the same duration");
    const [firstPath, secondPath] = assets.map((row) => join(defaultVolume(box.dir), row.clipPath));
    const hashOf = async (path: string) => new Bun.CryptoHasher("sha256").update(await Bun.file(path).arrayBuffer()).digest("hex");
    const goodHash = await hashOf(firstPath);
    const differentHash = await hashOf(secondPath);
    expect(differentHash).not.toBe(goodHash);
    copyFileSync(secondPath, firstPath);
    const entry = await server.post("/exports", { name: "Changed synthetic input", filters: { format: "videos" } });
    const failed = await until(async () => {
      const value = await server.api(`/exports/${entry.id}`);
      return value.state === "failed" ? value : undefined;
    }, "rejection of modified registered clip");
    expect(failed.lastError).toMatch(/asset (size|checksum) differs from registration/);
    expect((await server.request(`/exports/${entry.id}/manifest`)).status).toBe(409);
  });
}, 40_000);

test("automatic negative review and processing support UNKNOWN exports in all formats and reject changed landmarks", async () => {
  await isolated(async (box, start) => {
    const server = await start();
    const id = await reviewFixture(server, box.dir, await vocabulary(server));
    const { samples } = await server.api(`/samples?sessionId=${id}`);
    const proposal = samples.find((sample: any) => sample.labelOrdinal === 0 && sample.negativeClass === "unknown" && sample.state === "proposed");
    expect(proposal?.state).toBe("proposed");
    const samplePath = `/samples/${proposal.id}`;
    const classified = await server.api(samplePath, json("PATCH", {
      expectedVersion: proposal.version, negativeClass: "transition",
    }));
    const approved = await server.api(samplePath, json("PATCH", {
      expectedVersion: classified.version, state: "reviewed",
    }));
    expect((await server.post(`/sessions/${id}/process`, {
      scope: "selected", sampleIds: [proposal.id], includeNegative: true,
    })).queued).toBe(1);
    await until(async () => (await server.api(samplePath)).processingState === "ready" || undefined, "processed negative");
    let bothManifest: any;
    for (const format of ["videos", "landmarks", "both"]) {
      const entry = await server.post("/exports", {
        name: `Synthetic UNKNOWN ${format}`, filters: { format, includeNegatives: true, groupNegativesAsUnknown: true },
      });
      await until(async () => (await server.api(`/exports/${entry.id}`)).state === "succeeded" || undefined, `${format} export`);
      const manifest = await server.api(`/exports/${entry.id}/manifest`);
      if (format === "both") bothManifest = manifest;
      expect(manifest.clips).toHaveLength(1);
      expect(manifest.clips[0]).toMatchObject({
        sampleId: proposal.id, trainingLabel: "UNKNOWN", negativeClass: "transition", annotationVersion: approved.version,
      });
      expect(Boolean(manifest.clips[0].relpath)).toBe(format !== "landmarks");
      expect(Boolean(manifest.clips[0].landmarkPath)).toBe(format !== "videos");
      expect(await server.post(`/exports/${entry.id}/validate`)).toMatchObject({ valid: true });
    }
    const registeredLandmark = new Database(box.db, { create: false, readwrite: true });
    let rel: string;
    let registeredBytes: number;
    try {
      const asset = registeredLandmark.query(
        "SELECT relpath,bytes,sha256 FROM media_assets WHERE session_id=? AND kind='landmarks' AND relpath LIKE ? ORDER BY created_at_ms DESC LIMIT 1",
      ).get(id, `%/${proposal.id}/v${approved.version}/%`) as { relpath: string; bytes: number; sha256: string } | null;
      expect(asset).not.toBeNull();
      expect(asset!.relpath).toContain(`/landmarks/${proposal.id}/v${approved.version}/`);
      expect(bothManifest.clips[0]).toMatchObject({
        sampleId: proposal.id, annotationVersion: approved.version,
        landmarkSha256: asset!.sha256,
      });
      rel = asset!.relpath;
      registeredBytes = asset!.bytes;
    } finally {
      registeredLandmark.close();
    }
    const path = join(defaultVolume(box.dir), rel);
    const bytes = readFileSync(path);
    expect(bytes.byteLength).toBeGreaterThan(0);
    expect(bytes.byteLength).toBe(registeredBytes!);
    const index = bytes.indexOf(Buffer.from('"x":')) + 4;
    expect(index).toBeGreaterThan(3);
    bytes[index] = bytes[index] === 48 ? 49 : 48;
    writeFileSync(path, bytes);
    expect(statSync(path).size).toBe(registeredBytes!);
    const entry = await server.post("/exports", { name: "Changed registered landmarks", filters: { format: "both", includeNegatives: true } });
    const failed = await until(async () => {
      const value = await server.api(`/exports/${entry.id}`);
      return value.state === "failed" ? value : undefined;
    }, "same-size landmark replacement rejected");
    expect(failed.lastError).toContain("asset checksum differs from registration");
  });
}, 60_000);
