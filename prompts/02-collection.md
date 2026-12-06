# Phase 02-collection
Read AGENTS.md and docs/STATE.md plus relevant skills. Use up to three independent subagents, no overlapping writes.
Implement CSV/XLSX preview and validated import, consent, participant assignment, camera preview, label order, repetitions, Next/Repeat/Skip/Pause/Finish, recording chunks and timeline events, bounded queues, crash recovery, storage selection and disk failure handling. Automatic provisional sample jobs. No heavy processing while recording. Test with synthetic media; verify source decodability and event clock. Gate: end-to-end synthetic collection, fault tests and no unbounded application buffers.
Run relevant checks, record exact results and update STATE and DECISIONS. Stop dependent work if critical gate fails; do not fabricate evidence.
