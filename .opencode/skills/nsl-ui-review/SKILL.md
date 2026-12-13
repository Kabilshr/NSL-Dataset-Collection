---
name: nsl-ui-review
description: Practical review checklist for any UI change in this repository. Use before committing interface work or when asked to review screens.
---

# NSL UI review checklist

Work through these points and report findings as `file:line` items. Fix or file each finding; do not leave silent gaps.

## Workflow
- [ ] The task a user performs most often takes the fewest steps; no separate registration/creation screens that could be one action.
- [ ] Repeat use inherits previous configuration (vocabulary, repetitions, camera, storage, contact).
- [ ] Interrupted or historical work remains reachable (resume, review, exports).

## Interface economy
- [ ] No badges, pills or decorative cards that repeat information available elsewhere.
- [ ] No manual Refresh buttons where the SSE stream or a refetch covers it; failure retries remain.
- [ ] No explanatory paragraphs where a label or empty state suffices.
- [ ] No nonfunctional controls; every button does what its label says.

## Hierarchy and visuals
- [ ] One heading per region; clear primary action; secondary actions visually quieter.
- [ ] Neutral surfaces, simple borders, one accent color; no gradients, shadows or rounded-box nesting.
- [ ] Devanagari legible at every used size; `lang="ne"` set on Nepali content, English secondary.

## Responsiveness
- [ ] Verified at 1440×900, 1280×800, 1024×768 and a tablet width; no overflow or clipped controls.
- [ ] Camera view keeps the full frame visible with `object-fit: contain`.

## Accessibility
- [ ] Form fields have labels; validation messages are announced (`role="alert"`/`aria-live`) and describe the fix.
- [ ] Visible keyboard focus on all interactive elements; logical tab order; shortcuts documented and not accidental (no key firing while typing).
- [ ] Controls meet minimum target sizes; state is not conveyed by color alone; no time-limited interactions that punish slow users.
- [ ] Do not claim full WCAG 2.2 AA compliance without an audit; list what was checked.

## Component system
- [ ] Reuses `components/ui` primitives (`Button`, `Input`, `Select`, `Checkbox`, `Table`, `AlertDialog`, …) instead of a near-identical local control.
- [ ] No duplicate primitive implementations, dead component files or orphaned CSS.
- [ ] Radix primitives are not mixed with an equivalent Base UI implementation for the same role.
- [ ] Domain-only controls (timeline, playback, overlay) remain custom and are not replaced by generic widgets.

## Dense lists and sidebars
- [ ] Filter values state their category; native keyboard behaviour is intact.
- [ ] Icon-only statistics have accessible names and tooltips that work on
      hover and keyboard focus, and are not clipped by the scroll container.
- [ ] Group/list checkboxes are separate from row/accordion activation.
- [ ] Long Nepali labels stay primary and fully visible; secondary translations
      may clamp but expose the full text.
- [ ] The active item and bulk selection are distinguishable without colour
      alone.

## Timeline interaction
- [ ] Dragging an interval or handle moves it visibly under the pointer before release.
- [ ] Rejecting a drag outside the track leaves no stuck state; a second drag still works.
- [ ] Attempt-window constraints show a readable message instead of a silent snap-back.
- [ ] Positive and negative/UNKNOWN lanes are separate; historical bars are non-interactive.
- [ ] Ruler scrubbing and the playhead grip seek without creating revisions.
- [ ] Snap controls and guides are visible/accessible, and the saved millisecond
      matches the guide. Protected/rejected coverage is distinguishable without colour.
- [ ] Trim time, signed adjustment and duration agree with the inspector and
      source preview; the feedback cannot intercept the pointer.
- [ ] Manual navigation does not fight Follow playhead. Context actions have
      pointer, keyboard and touch entry points and invoke the existing handlers.
- [ ] Browser evidence covers all six editor sizes, including open contextual
      actions, independent timeline navigation, and actionable playback scope.

## Function
- [ ] Data comes from the API; loading, empty and error states exist for every async view.
- [ ] Recording continuity: the camera stream never remounts on state changes; presentation overlay is a sibling of the video element.
- [ ] Duplicate-submit protection on every mutating action (disabled state or request id).
- [ ] Timers, streams, quality monitors and subscriptions are cleaned up on unmount.

## Privacy and offline
- [ ] Participant names/external references appear nowhere in exports, filenames or manifests; participant ID (NSLxx) is the only identifier.
- [ ] No network calls beyond the loopback API and locally served models; no CDNs, external fonts or analytics.
- [ ] Screenshots or fixtures used in reviews contain synthetic data only.
