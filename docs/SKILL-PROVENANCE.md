# Skill provenance and local adaptations

All upstream repositories were cloned or fetched read-only on 2026-12-11. No
upstream installation script, MCP server, plugin or global package was run. Only
the skills listed below were installed under `.opencode/skills`; each external
skill has a local `SOURCES.md` and the license texts are in
`.opencode/skills/THIRD-PARTY-LICENSES/`.

## External skills installed

| Skill | Upstream path | Pinned revision | License | Local adaptation |
| --- | --- | --- | --- | --- |
| `systematic-debugging` | [obra/superpowers](https://github.com/obra/superpowers/tree/main/skills/systematic-debugging) | `22f0b463e7a5e579904dd6211a520321035526f7` | MIT | Root-cause/defense/condition docs kept; npm-specific `find-polluter.sh` omitted; NSL synthetic-evidence note added. |
| `verification-before-completion` | [obra/superpowers](https://github.com/obra/superpowers/tree/main/skills/verification-before-completion) | `22f0b463e7a5e579904dd6211a520321035526f7` | MIT | Repository gate commands and independent-evidence note added. |
| `dispatching-parallel-agents` | [obra/superpowers](https://github.com/obra/superpowers/tree/main/skills/dispatching-parallel-agents) | `22f0b463e7a5e579904dd6211a520321035526f7` | MIT | Three-subagent cap, disjoint ownership and no-commit rule added. |
| `test-driven-development` | [obra/superpowers](https://github.com/obra/superpowers/tree/main/skills/test-driven-development) | `22f0b463e7a5e579904dd6211a520321035526f7` | MIT | No-assertion-weakening / synthetic-only note added. |
| `playwright-cli` | [microsoft/playwright-cli](https://github.com/microsoft/playwright-cli/tree/main/skills/playwright-cli) | `9d4d8e9a9070b2cb3438e64477b2f2674f52bce0` | Apache-2.0 | Global npm install replaced by the pinned Bun suites; synthetic-loopback/no-research-data constraints added. The upstream plan/generate/heal reference is retained for `nsl-qa`. |
| `vercel-react-best-practices` | [vercel-labs/agent-skills](https://github.com/vercel-labs/agent-skills/tree/main/skills/react-best-practices) | `5a37a6329fbad3666c3207392a6a7c0110e92efb` | MIT | React/Vite subset only: `server-*`, `rendering-hydration-*`, `async-api-routes` and the Next.js compiled guide removed. Description and scope rewritten; no new dependencies. |
| `golang-concurrency` | [samber/cc-skills-golang](https://github.com/samber/cc-skills-golang/tree/main/skills/golang-concurrency) | `545e9d9aaf00df6a5ac8ff6c7bb3f977a6621bbf` | MIT | `SKILL.md` + `references/`; evals omitted; NSL toolchain/commands/3-agent/no-auto-install note added. |
| `golang-performance` | [samber/cc-skills-golang](https://github.com/samber/cc-skills-golang/tree/main/skills/golang-performance) | `545e9d9aaf00df6a5ac8ff6c7bb3f977a6621bbf` | MIT | Same; `benchstat` optional and not installed. |
| `golang-testing` | [samber/cc-skills-golang](https://github.com/samber/cc-skills-golang/tree/main/skills/golang-testing) | `545e9d9aaf00df6a5ac8ff6c7bb3f977a6621bbf` | MIT | Same; `gotests` optional and not installed. |
| `golang-database` | [samber/cc-skills-golang](https://github.com/samber/cc-skills-golang/tree/main/skills/golang-database) | `545e9d9aaf00df6a5ac8ff6c7bb3f977a6621bbf` | MIT | Same; notes `modernc.org/sqlite` and the local schema contract. |
| `golang-troubleshooting` | [samber/cc-skills-golang](https://github.com/samber/cc-skills-golang/tree/main/skills/golang-troubleshooting) | `545e9d9aaf00df6a5ac8ff6c7bb3f977a6621bbf` | MIT | Same; `dlv` optional and not installed. |
| `golang-safety` | [samber/cc-skills-golang](https://github.com/samber/cc-skills-golang/tree/main/skills/golang-safety) | `545e9d9aaf00df6a5ac8ff6c7bb3f977a6621bbf` | MIT | Same; no runtime dependency added. |
| `differential-review` | [trailofbits/skills](https://github.com/trailofbits/skills/tree/main/plugins/differential-review/skills/differential-review) | `c8b882174a4a67ef0ff56ea9eb1f02fd62e764e5` | CC BY-SA 4.0 | Skill docs kept; upstream agent/command/assets omitted. Read-only-reviewer override: no file report, no shell, supplied evidence only. |
| `impeccable` | [pbakaus/impeccable](https://github.com/pbakaus/impeccable/tree/main/.opencode/skills/impeccable) | `bc91dceb9443dfa14e8c2f4b1e50cfeb30a8d382` | Apache-2.0 | `SKILL.md` + `reference/`; executable `scripts/` launcher, engine checksums and live-browser runtime omitted. Documented fallback + NSL constraints added. |
| `interface-design` | [Dammyjay93/interface-design](https://github.com/Dammyjay93/interface-design/tree/main/.claude/skills/interface-design) | `2f9be3206855bcb2d1d0af262c8bae25cba6658d` | MIT | Self-contained `SKILL.md`; upstream `agents/openai.yaml` wrapper omitted to avoid provider/model configuration. Project direction wins. |
| `property-based-testing` | [trailofbits/skills](https://github.com/trailofbits/skills/tree/main/plugins/property-based-testing/skills/property-based-testing) | `c8b882174a4a67ef0ff56ea9eb1f02fd62e764e5` | CC BY-SA 4.0 | Skill + references kept; evals/assets/agent omitted. No property-test dependency added; project targets and no-weakening rule added. |

## Project skills created or consolidated

| Skill | Purpose | Grounding |
| --- | --- | --- |
| `nsl-mediapipe-pipeline` | Worker protocol, sampling, features, models, boundary proposals and review-only rules. | `workers/vision`, `packages/contracts/src/worker.ts`, `apps/server/internal/vision`, `apps/server/internal/boundary`, worker/boundary tests. |
| `nsl-video-processing` | FFmpeg concat/probe/cut, finalization, version gating, landmark slicing and duration validation. | `apps/server/internal/media/ffmpeg.go`, `apps/server/internal/app/app.go`, `scripts/qa/recovery.test.ts`, Python sampler tests. |
| `nsl-dataset-integrity` | Schema, immutable sources, revisions, checksums, manifests, path safety and known gaps. | `docs/SCHEMA.md`, `store/editor.go`, `store/exports.go`, export/Explorer tests. |
| `nsl-recording-reliability` | Bounded capture queue, durable ack, jobs/leases, recovery, disk and freshness. | `apps/web/src/recording`, `apps/server/internal/ingest`, `store/jobs.go`, `scripts/qa`. |
| `nsl-dataset-privacy` | Consent, retention, pseudonymity, media/thumbnail access, export filters and honest gaps. | `store/participants.go`, `thumbnail_consent.go`, export handlers, privacy/thumbnail tests. |
| `nsl-dataset-ml-readiness` | Training eligibility, manifest-v3, labels, provenance, stats/coverage and splits. | `store/samples.go`, `app.go`, export validation/consistency, recovery/browser tests. |

## Existing skills retained

All previously installed project and frontend skills are retained:

| Skill | Source / provenance | Role after this change |
| --- | --- | --- |
| `nsl-collection-ux` | Project-authored | Authoritative UI design principles. |
| `nsl-ui-review` | Project-authored | UI review checklist. |
| `nsl-media-playback` | Project-authored | Review video/playback contract. |
| `nsl-responsive-editor` | Project-authored | Editor layout/viewport contract. |
| `nsl-timeline-interactions` | Project-authored | Timeline/drag/bulk contract. |
| `quality-gates` | Project-authored | Acceptance/resource gate checklist; now links dataset skills. |
| `frontend-capture` | Project-authored | Supporting browser capture technique; `nsl-recording-reliability` is authoritative. |
| `go-streaming` | Project-authored | Supporting Go ingest technique; `nsl-recording-reliability` is authoritative. |
| `sqlite-metadata` | Project-authored | Supporting metadata technique; `nsl-dataset-integrity` is authoritative. |
| `video-processing` | Project-authored | Supporting FFmpeg technique; `nsl-video-processing` is authoritative. |
| `multimodal-vision` | Project-authored | Supporting MediaPipe technique; `nsl-mediapipe-pipeline` is authoritative. |
| `frontend-design` | [anthropics/skills](https://github.com/anthropics/skills/tree/main/skills/frontend-design), commit `c82f95bc9d46` | Optional visual direction; project UX wins. |
| `web-design-guidelines` | [vercel-labs/agent-skills](https://github.com/vercel-labs/agent-skills/tree/main/skills/web-design-guidelines), commit `5a37a6329fba`; guideline snapshot `434b7f91364665f2f733b310ec54809bf8f37937` | Optional UI review checklist; project UX wins. |
| `shadcn` | [shadcn-ui/ui](https://github.com/shadcn-ui/ui/tree/main/skills/shadcn), fetched 2026-12-11 | Shared primitive guidance. Pre-existing provenance did not record a commit; treat it as an unpinned legacy snapshot and re-pin before updating. |

## Permission handling

Harness-specific `allowed-tools` declarations were removed from imported skills
(and from the existing `shadcn` snapshot) so they cannot grant tool access that
conflicts with the project agent permissions. In particular, the read-only
`reviewer` must not inherit `Write`/`Bash` from `differential-review`, and Go
skills must not grant `Agent` when subagent spawning is denied. Skill content
still describes the intended commands; the agent and project permission layers
remain authoritative.

## Duplicate and overlap decisions

- The six `nsl-*` contract skills are authoritative; the five existing generic
  technique skills are explicitly marked as supporting and link back. This keeps
  the existing library while avoiding two competing contracts.
- `web-design-guidelines` was already installed at the pinned Vercel revision; it
  was not re-installed.
- Playwright's official planner, generator and healer are **not separate agent
  files** at the pinned revision. They are roles in
  `playwright-cli/references/test-generation.md`; the `nsl-qa` agent reuses that
  plan → generate → heal workflow instead of creating duplicate agents.
- Go: only the six requested skills were installed. `golang-benchmark`,
  `golang-security`, `golang-stretchr-testify` and other upstream skills are not
  installed; cross-references to them are informational.
- Trail of Bits: only `differential-review` and `property-based-testing` were
  installed; their upstream agents/commands and unrelated plugins were omitted.

## Unavailable or intentionally not installed

- No `playwright-cli` binary was installed. The skill is gated to an existing
  installation; otherwise the repository's Bun/Playwright suites are used.
- Go optional tools `benchstat`, `gotests`, `dlv` and `golangci-lint` are not
  installed; the skills say to ask before adding them.
- Vercel Next.js/RSC/server/hydration rules are intentionally absent because
  this project is a React 19 + Vite SPA.
- The Trail of Bits differential-review file-output rule is overridden for the
  read-only reviewer.
- The upstream least-squares clock-fit documentation is not implemented in the
  code; the skills state that honestly.
