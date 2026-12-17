# NSL Dataset Collector

Local-first software for collecting, reviewing, and exporting Nepali Sign
Language dataset recordings. The application runs on your machine; the current
build has no recording or dataset upload path.

## Quick start

### Requirements

- [Bun](https://bun.sh) 1.3 or newer
- Go
- [uv](https://docs.astral.sh/uv/)
- FFmpeg and `ffprobe`
- Native Python 3.11 for the optional MediaPipe vision worker

Install Bun first if it is not already available. Then clone the repository
and run the project setup command:

```sh
git clone https://github.com/Kabilshr/NSL-Dataset-Collection.git
cd NSL-Dataset-Collection
bun run setup
```

`bun run setup` checks for required tools, installs the JavaScript workspace
dependencies and downloads Go modules. It does not install system-wide Go,
FFmpeg, `ffprobe`, or `uv`; install any missing tool using its official
instructions, or place supported local Go/FFmpeg binaries under `.tools/`.
The optional vision worker environment is prepared with `uv` when available.
The app launcher also checks dependencies and provisions project-local items
when possible. On first launch, missing browser MediaPipe models are downloaded;
connect to the internet for this initial setup. After dependencies and models
are present, normal startup and local collection work offline.

### Run the application

From the repository root:

```sh
bun run start
```

On first launch, this command prepares dependencies and models, applies
database migrations, builds only stale components, then serves the web app and
API together at **http://localhost:8787**. Leave the terminal running and open
that address in a browser. Stop the server with **Ctrl+C**.

The launcher uses port `8787` and will report an error rather than silently
switching ports if it is already occupied. To use another port explicitly:

```sh
NSL_PORT=8788 bun run start
```

For a separate data directory:

```sh
NSL_DATA="$HOME/nsl-collector-data" bun run start
```

The default data directory is `data/` in the repository. It contains the
SQLite database, recordings, processing artifacts, and exports. Treat it as
private research data: do not commit it, share it, or copy it to an external
destination without the required consent and authorization.

## First collection

1. Open **Vocabulary**, choose **Import files**, and import a CSV or XLSX
   vocabulary. A CSV template is available in the import dialog.
2. Select the set and choose **Use for collection**.
3. In **Settings**, review repetitions, camera profile, and storage location.
4. In **Collect**, follow the consent flow before starting a session. Use the
   participant’s assigned pseudonymous ID and confirm the recording setup.
5. After recording, review samples and boundaries before approving or exporting
   clips. Automatic boundaries are proposals, not labels.

See [Operations](docs/OPERATIONS.md) for the daily workflow, storage layout,
recovery behavior, and data handling. See the
[Review workflow](docs/REVIEW-WORKFLOW.md) for reviewing and approving
recordings.

## Development and maintenance

```sh
bun run dev       # Go API at http://127.0.0.1:8787 and Vite at :5173
bun run setup     # Check tools and install project dependencies
bun run doctor    # Diagnose tool versions, data directory, build and worker
bun run build     # Build the web UI and Go server
bun run test      # Contracts, typecheck, Go tests/vet, and web tests
```

The production-style `bun run start` command remains the recommended way to
run the complete application. After dependencies and models are present, normal
startup and local collection work offline.

## More documentation

- [Operations and storage](docs/OPERATIONS.md)
- [Review workflow](docs/REVIEW-WORKFLOW.md)
- [Requirements](docs/REQUIREMENTS.md)
- [Automated acceptance and QA](docs/AUTOMATED-ACCEPTANCE.md)
