---
name: nsl-collection-ux
description: NSL collector design principles. Use when building or changing any UI in this repository — administrator screens, the volunteer recording flow, or shared components.
---

# NSL collection UX

This is a research recording station, not a commercial SaaS dashboard.

## Permanent principles

- Configure once, collect repeatedly, process afterward.
- Minimal interface, maximum functionality. Every visible control must be purposeful and functional; if a control cannot be wired to real behaviour, remove it.
- Linear volunteer onboarding: introduction → camera check → sign presentation → recording → completion → next volunteer.
- Collection configuration (vocabulary, repetitions, camera, storage, contact) is set once in Settings/Vocabulary and inherited by every new volunteer. Session snapshots freeze the configuration a session actually used.
- Nepali-first bilingual volunteer experience: large Nepali text, smaller English secondary, `lang="ne"` on Devanagari content.
- Camera-first recording interface: near-fullscreen mirrored preview, unmirrored recorded footage, stable framing, no automatic zoom or cropping, no remounting of the stream during transitions.
- No redundant badges, status pills, decorative cards, gradients, hero sections or explanatory paragraphs. Surface state only when it requires action or is genuinely operational.
- No fake functionality and no routine manual refresh buttons. Use the SSE stream and refetch affected queries; keep retry controls only for real failures.
- No technical terminology in the volunteer experience. Upload queue, chunks, codecs and sessions are administrator concepts; the volunteer sees sign, repetition and time.
- External consent documentation: the app stores a generated participant ID (NSL01, NSL02, …) that the administrator writes on the external consent form. Never build in-app consent forms or confirmation checkboxes; the Collect page is name → generated ID → Start session. Starting records an operator attestation for collection/retention only; publication/sharing is never inferred and must be handled separately before public export.
- Participant privacy: participant ID is pseudonymous and consistent through sessions, samples, clips and exports. Names and any local administrative fields never appear in manifests, filenames, CSV/XLSX/JSON exports or packages. Footage is face-visible and therefore identifiable; describe it as pseudonymous, not anonymous.
- Quality indicators must be truthful: a green check only after an actual positive measurement; pending (○) while unknown; unavailable (–) when monitoring cannot run. Never show "Quality: OK" from missing data. Lighting is measured from frame luminance, not assumed.
- Recording diagnostics (queue, chunk sequence, codec, landmark counts, retries, errors) live in a hidden operator panel (key D, closed by default); the volunteer sees only actionable bilingual warnings and critical failures.
- Reliable recording beats visual effects: bounded queues, durable chunk acknowledgement, explicit failure states, deferred processing. No expensive rendering, animations or continuous timers on the camera screen.

## Workflow rules

- The Collect page is the landing page: New Volunteer form (name, generated ID with copy button, active configuration summary, Start Session) plus resume options for interrupted sessions.
- The generated participant ID is reserved by the backend before it is shown; it is never editable and never recycled, numbering gaps are acceptable.
- Returning volunteers reuse their original ID through the existing-participant search; names never auto-merge participants.
- Session completion ends with a "Next volunteer" action that clears the previous participant's name, reference and temporary state while retaining configuration.
- Review and exports remain administrator tools: proposed boundaries always require human approval; exports exclude material without the needed external permission and record exclusions.

## Review editor samples sidebar

- Keep native selects with the category inside the value (`Status: Proposed`,
  `Type: All`); no external labels and no custom dropdown.
- Use a tri-state select-all checkbox with an `All N` count, not a text button.
  Show the selected count only when it is non-zero and state how many
  selections fall outside the current filter.
- Group headers: Nepali label first, English translation as a clamped secondary
  line, sign ID once. Coverage is icon-and-number statistics with accessible
  labels and tooltips; keep the textual summary available to assistive tech.
- Put the group checkbox beside the accordion trigger, never inside it, with a
  ≥28 px hit area and only visible selectable rows in scope.
- Repetition rows are two lines: `Rep N` + shape-distinct status icon, then
  duration and optional manual-edit/corrected flags. Distinguish the current
  annotation (surface + accent edge) from bulk selection (checkbox + ring).
- Preserve original repetition numbers, coverage maths and corrected-label
  provenance; filtering never changes counts.

## Shared component system

- Use the primitives in `apps/web/src/components/ui/` (`Button`, `Input`,
  `Select`, `Checkbox`, `Toggle`, `Slider`, `Accordion`, `Sheet`, `Tooltip`,
  `Table`, `Breadcrumb`, `AlertDialog`, `Toaster`) before creating a new control.
  They follow the shadcn/ui API on Radix primitives, styled with the existing
  CSS tokens; do not introduce a second styling system or duplicate a primitive.
- Domain controls stay custom: timeline intervals and drag handles, the video
  playback controller, MediaPipe overlay, annotation versioning, negative
  reconciliation and Explorer data handling.
- New UI must not reintroduce `.button`-style one-off markup where a shared
  primitive exists. Check imports for orphaned or duplicated components.

## Reference skills

Load `frontend-design` for visual direction and `web-design-guidelines` for review checklists when they add value beyond these rules; this skill wins on conflict.
