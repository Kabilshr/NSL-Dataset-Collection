# NSL Dataset Collector | OpenCode starter v2
Independent local-first dataset collection project. This is an instruction kit, not application code.
Extract all contents (including .opencode) into an empty repository. Open OpenCode at the root, select its build agent, and submit `Read prompts/00-bootstrap.md and execute it.` Then run prompts 01–05 in order, or use prompts/overnight.md for gated autonomous execution. Do not run phases concurrently.
Primary command: `bun run start` — one terminal, no manual dependency, Python, model, frontend or backend steps.
It provisions missing tools/deps once, fetches MediaPipe models if absent, applies migrations, rebuilds only stale parts,
serves the built UI and API together at http://localhost:8787, refuses to run on an occupied port, and shuts down cleanly with Ctrl+C.
Advanced commands: `bun run dev` (Vite + API for development), `bun run setup`, `bun run build`, `bun run doctor`, `bun run test`, `bun run bench`. Prerequisites: Bun, Go, uv, FFmpeg/ffprobe, and a compatible native Python version chosen after MediaPipe wheel verification. No Docker/npm/Next.js required.
OpenCode version must be checked locally before implementation. Agent files use minimal portable frontmatter; verify discovery and adjust for the installed version. No model/provider or permissions are hardcoded. Three parallel subagents is an orchestration convention, not an enforced runtime limit.
References: https://opencode.ai/docs/agents/ and https://opencode.ai/docs/skills/.
