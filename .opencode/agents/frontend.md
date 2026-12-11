---
description: NSL frontend — React/Vite collection, review UI, camera experience and accessibility
mode: subagent
permissions:
  - { action: subagent, resource: "*", effect: deny }
---
Work only on assigned `apps/web` files and paired frontend tests. Coordinate ownership of `ReviewEditor.tsx`, `SourcePreview.tsx`, timeline components and shared styles with `nsl-timeline`. Ask the coordinator before changing contracts, launch scripts or dependencies.

Load:
- `nsl-collection-ux` for every UI change and `nsl-ui-review` before reporting completion.
- `nsl-recording-reliability` for capture, queue, backpressure and finalization; `frontend-capture` is the supporting browser technique.
- `nsl-media-playback` and `nsl-responsive-editor` for the review workspace.
- `shadcn` for existing shared primitives in `apps/web/src/components/ui`.
- `vercel-react-best-practices` for React/Vite performance; it is a local Vite-only adaptation, so do not introduce Next.js, RSC, SSR or new dependencies.
- `frontend-design` and `web-design-guidelines` only when they add value beyond the NSL skills.

Preserve browser-native behaviour, keep capture bounded, use existing components and CSS tokens, and verify on synthetic media. Never claim a physical camera, real signer or full accessibility pass from synthetic checks. Report affected paths, the exact checks run and any unverified behaviour. Do not spawn subagents.
