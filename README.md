# NSL Dataset Collector | OpenCode starter v2
Independent local-first dataset collection project. This is an instruction kit, not application code.
Extract all contents (including .opencode) into an empty repository. Open OpenCode at the root, select its build agent, and submit `Read prompts/00-bootstrap.md and execute it.` Then run prompts 01–05 in order, or use prompts/overnight.md for gated autonomous execution. Do not run phases concurrently.
Target commands to be implemented: `bun run setup`, `bun run dev`, `bun run build`, `bun run start`, `bun run doctor`, `bun run test`. One terminal; no manual Python activation. Prerequisites: Bun, Go, uv, FFmpeg/ffprobe, and a compatible native Python version chosen after MediaPipe wheel verification. No Docker/npm/Next.js required.
OpenCode version must be checked locally before implementation. Agent files use minimal portable frontmatter; verify discovery and adjust for the installed version. No model/provider or permissions are hardcoded. Three parallel subagents is an orchestration convention, not an enforced runtime limit.
References: https://opencode.ai/docs/agents/ and https://opencode.ai/docs/skills/.
