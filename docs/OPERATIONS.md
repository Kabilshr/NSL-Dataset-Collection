# Operations

## Daily collection workflow

1. Vocabulary: import a CSV/XLSX once and press "Use for collection".
2. Settings: repetitions (default 2), camera profile, storage, contact email.
3. Collect: type the volunteer's name — the backend reserves the next `NSLxx` ID;
   write that ID on the external consent form, confirm the checkbox, Start session.
4. The volunteer completes intro -> camera check -> signs; on completion choose
   "Next volunteer" and repeat from step 3.

## First run

```
bun run setup      # checks tools, installs JS deps, Go modules, optional uv worker
bun run doctor     # versions, data dir writability, build and worker status
bun run dev        # Go API on 127.0.0.1:8787 + Vite on 127.0.0.1:5173
```

Production-style local run (one terminal, Go serves the built UI):

```
bun run build
bun run start
```

`bun run test` runs contract checks, TypeScript typecheck, Go tests and Go vet, then the
web tests. `bun run bench` runs the loopback ingest memory harness.

## Storage layout

```
data/nsl.db                     SQLite (WAL)
data/.ingest_secret             local HMAC secret for ingest tokens (0600)
data/volumes/default/sessions/<id>/chunks/   durable MediaRecorder fragments
data/volumes/default/sessions/<id>/source/   concatenated source after finalize
data/volumes/default/sessions/<id>/features/ optional worker artifacts
data/volumes/default/sessions/<id>/clips/    per-sample review clips
data/volumes/default/exports/<name>-<id>/    dataset export with manifests
```

External volumes are registered by path and resolved by id; the server rejects `..`,
absolute paths and symlink escapes. It never silently switches to another volume.

## Recovery

On startup and on `POST /api/v1/sessions/{id}/recover`:

- chunk rows with missing files are removed from the tail and `last_seq` is reset;
- orphan temp files (`.part`) are ignored, never acknowledged;
- a session left recording/paused becomes `interrupted` and can resume (new segment)
  or finish;
- a session left finalizing is re-queued for concatenation.

Nothing is deleted automatically beyond incomplete chunk rows. Sessions are not
garbage-collected.

## Failure surface

- Disk below 2 GiB: health reports `lowSpace`; below 512 MiB the recorder must stop.
- Volume removed: writes fail with `storage_unavailable`; the UI must show it.
- Source not decodable by ffprobe: session becomes `failed` with the ffprobe error.
- Vision worker missing: proposals are anchor-only at low confidence; collection is
  unaffected.
- Job failures are retried with backoff (3 attempts) and can be retried from the UI.

## Data handling

Never commit `data/`, recordings, features, exports or databases; they are gitignored.
Backups are manual copies of the export directory. No data leaves the machine in this
build; there is no upload code path.
