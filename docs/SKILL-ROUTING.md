# Skill routing and agent map

This is the concise routing guide for NSL work. Load the authoritative project
skill first; load supporting or external skills only for the technique the task
actually needs. Provenance and local adaptations are in
[SKILL-PROVENANCE.md](SKILL-PROVENANCE.md).

## Agent map

OpenCode derives the agent id from the file name. The requested NSL role names
map to the existing agent ids below so model assignments and configuration stay
unchanged. Do not create duplicate alias agents.

| Requested role | OpenCode id | Mode | Owns | Read-only |
| --- | --- | --- | --- | --- |
| nsl-architect | `architect` | subagent | assigned docs, `packages/contracts` | no runtime code |
| nsl-backend | `backend` | subagent | assigned `apps/server` + Go tests | no |
| nsl-frontend | `frontend` | subagent | assigned `apps/web` + frontend tests | no |
| nsl-vision | `vision` | subagent | assigned `workers/vision` + tests | no |
| nsl-timeline | `nsl-timeline` | subagent | timeline/drag/bulk components + browser cases | no |
| nsl-qa | `nsl-qa` | subagent | `scripts/qa` fixtures/tests | no product code |
| nsl-integrity-reviewer | `reviewer` | subagent | assigned diff/contracts/evidence | **yes** |
| nsl-performance | `nsl-performance` | subagent | performance harness + evidence | no runtime optimisation |

All subagents deny spawning further subagents. The reviewer additionally denies
edit, shell and browser actions. The coordinator owns staging, commits,
integration gates and the three-subagent limit.

## Task routing

| Task | Load first (authoritative) | Supporting / conditional |
| --- | --- | --- |
| Capture, chunk queue, ingest, finalization, recovery | `nsl-recording-reliability` | `frontend-capture`, `go-streaming`, `quality-gates` |
| MediaPipe worker, features, boundary proposals | `nsl-mediapipe-pipeline` | `multimodal-vision`, `property-based-testing` |
| FFmpeg concat/probe/cut, clips, landmark slices | `nsl-video-processing` | `video-processing` |
| Schema, revisions, checksums, manifests, path safety | `nsl-dataset-integrity` | `sqlite-metadata`, `differential-review` |
| Consent, retention, pseudonymity, media access | `nsl-dataset-privacy` | `nsl-dataset-integrity` |
| Training readiness, exports, labels, splits, coverage | `nsl-dataset-ml-readiness` | `nsl-dataset-integrity`, `nsl-dataset-privacy` |
| Any administrator/volunteer UI | `nsl-collection-ux`, `nsl-ui-review` | `impeccable`, `interface-design`, `frontend-design`, `web-design-guidelines`, `shadcn` |
| UI critique, polish or visual system | `impeccable` | `interface-design`, `nsl-collection-ux` |
| Review video/playback | `nsl-media-playback` | `nsl-responsive-editor` |
| Timeline, drag, bulk trim | `nsl-timeline-interactions` | `nsl-media-playback`, `nsl-responsive-editor`, `nsl-dataset-integrity` |
| React/Vite performance | `vercel-react-best-practices` | measure first; do not add dependencies |
| Acceptance/recovery/browser tests | `quality-gates` | `verification-before-completion`, `test-driven-development`, `systematic-debugging`, `property-based-testing`, `playwright-cli` |
| Security-focused diff review | `differential-review` | `nsl-dataset-privacy`, `nsl-dataset-integrity` |
| Go concurrency/goroutines/leases | `golang-concurrency` | `golang-safety`, `golang-testing` |
| Go database/SQLite/transactions | `golang-database` | `golang-safety`, `golang-testing` |
| Go failure or race investigation | `golang-troubleshooting` | `systematic-debugging` |
| Go measured bottleneck | `golang-performance` | `nsl-performance` evidence |
| Go tests/fuzzing/leaks | `golang-testing` | `property-based-testing` |

## Agent → skills

| Agent | Primary skills | Constraints |
| --- | --- | --- |
| `architect` | `nsl-dataset-integrity`, `nsl-recording-reliability`, `nsl-dataset-privacy`, `nsl-dataset-ml-readiness` | Contracts/docs only; distinguish enforced invariants from gaps. |
| `backend` | `nsl-recording-reliability`, `nsl-dataset-integrity`, `nsl-dataset-privacy`, `nsl-dataset-ml-readiness`, matching `golang-*` | Synthetic storage; no optional tool installs; no assertion weakening. |
| `frontend` | `nsl-collection-ux`, `nsl-ui-review`, `impeccable`, `interface-design`, `nsl-recording-reliability`, `nsl-media-playback`, `nsl-responsive-editor`, `shadcn`, `vercel-react-best-practices` | React/Vite only; no Next.js; existing components; synthetic media. |
| `vision` | `nsl-mediapipe-pipeline`, `nsl-video-processing`, `nsl-dataset-ml-readiness`, `golang-testing`, `property-based-testing` | Local models/synthetic sources; proposals only; never infer sign correctness. |
| `nsl-timeline` | `nsl-timeline-interactions`, `nsl-media-playback`, `nsl-responsive-editor`, `nsl-dataset-integrity` | Real pointer events; persisted values; one revision per gesture. |
| `nsl-qa` | `quality-gates`, `verification-before-completion`, `test-driven-development`, `systematic-debugging`, `property-based-testing`, `playwright-cli` + scenario skills | Never weaken assertions or add skips/retries/timeouts; synthetic only; physical acceptance separate. |
| `reviewer` | `nsl-dataset-integrity`, `nsl-dataset-privacy`, `nsl-dataset-ml-readiness`, `differential-review`, `verification-before-completion` | Read-only; no shell/edit/browser; evidence required for every defect and success claim. |
| `nsl-performance` | `quality-gates`, `golang-performance`, `golang-troubleshooting`, `nsl-recording-reliability`, `nsl-mediapipe-pipeline`, `nsl-video-processing`, `nsl-dataset-ml-readiness` | Bounded synthetic workloads; record baseline and limitations; no unmeasured ceilings. |

## Operating rules

- **Authoritative versus supporting.** The `nsl-*` skills own NSL contracts and
  acceptance evidence. `frontend-capture`, `go-streaming`, `sqlite-metadata`,
  `video-processing` and `multimodal-vision` are supporting techniques. On
  conflict, the NSL skill and `docs/SCHEMA.md` / `packages/contracts` win.
- **Three subagents.** The coordinator assigns disjoint file ownership, locks
  shared contracts before dispatch and runs integration gates. Subagents report
  changes and results; they do not stage, commit or push.
- **Evidence before claims.** Use `verification-before-completion`: exact
  command, commit, exit status and output. A subagent report is not independent
  evidence.
- **No weakened tests.** QA and implementation agents may not delete coverage,
  loosen assertions, add skips/retries or increase timeouts to obtain a pass.
- **No Next.js or npm.** The Vercel skill is a React/Vite subset. Do not add
  Next.js, RSC, SSR or package-manager changes.
- **No research data.** Use synthetic fixtures and temporary loopback storage.
  Never upload or commit recordings, landmarks, identifiers, databases or
  private metadata.
- **No global installs or upstream scripts.** External skills are pinned and
  adapted locally; optional tools are not installed automatically.

## Discovery check

```sh
opencode debug agents
opencode api GET /api/skill -H "x-opencode-directory: $PWD"
find .opencode/skills -maxdepth 2 -name SKILL.md | sort
```

Verified 2026-12-11: `opencode debug agents` exited 0 with all eight NSL agents,
and `/api/skill` returned 41 available skills for this directory (34 project
skills plus 7 global/custom skills). OpenCode discovers project skills from
`.opencode/skills/<name>/SKILL.md` and agents from `.opencode/agents/<name>.md`.
Reload OpenCode after adding files.
