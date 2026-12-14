# NSL Dataset Collector

Local-first collection, review, and export for a Nepali Sign Language dataset.
In **Review**, open a completed recording, choose a sign repetition, set and
preview its start and end, then select **Approve & Next**. **Export Approved
Clips** produces individual MP4 files for that recording.
See the [review workflow](docs/REVIEW-WORKFLOW.md) for details.

Primary command: `bun run start` — one terminal, no manual dependency, Python, model, frontend or backend steps.
It provisions missing tools/deps once, fetches MediaPipe models if absent, applies migrations, rebuilds only stale parts,
serves the built UI and API together at http://localhost:8787, refuses to run on an occupied port, and shuts down cleanly with Ctrl+C.
Advanced commands: `bun run dev` (Vite + API for development), `bun run setup`, `bun run build`, `bun run doctor`, `bun run test`, `bun run bench`. Prerequisites: Bun, Go, uv, FFmpeg/ffprobe, and a compatible native Python version chosen after MediaPipe wheel verification. No Docker/npm/Next.js required.
OpenCode version must be checked locally before implementation. Agent files use minimal portable frontmatter; verify discovery and adjust for the installed version. No model/provider or permissions are hardcoded. Three parallel subagents is an orchestration convention, not an enforced runtime limit.
References: https://opencode.ai/docs/agents/ and https://opencode.ai/docs/skills/.
