---
name: vercel-react-best-practices
description: React performance guidance adapted from Vercel Engineering for a React 19 + Vite SPA. Use when writing, reviewing or refactoring React components, hooks, data fetching, rendering, or bundle behaviour in apps/web. This local adaptation excludes Next.js, RSC and SSR-only guidance.
license: MIT
metadata:
  author: vercel
  version: "1.0.0"
  local-adaptation: "React/Vite subset; 56 rule files retained; Next.js/RSC/server and hydration rules removed"
---

# Vercel React Best Practices (React + Vite subset)

Upstream: [vercel-labs/agent-skills — react-best-practices](https://github.com/vercel-labs/agent-skills/tree/main/skills/react-best-practices),
pinned in [SOURCES.md](SOURCES.md). The upstream guide covers React and Next.js;
this project is a **React 19 + Vite single-page application served by Go**. Only
React/Vite-compatible guidance is installed here.

## Scope and precedence

- Apply these rules to `apps/web` React code only.
- **Do not introduce Next.js, RSC, server actions, `next/dynamic`, `next/image`,
  SSR hydration workarounds, or any new dependency.** Translate examples to
  Vite/React equivalents (`React.lazy` + `Suspense`, native `<link>`/module
  preload, `fetch`/the existing API client).
- The project skills `nsl-collection-ux`, `nsl-ui-review`,
  `nsl-media-playback`, `nsl-responsive-editor` and
  `nsl-timeline-interactions` take precedence on conflict.
- Do not add `swr`, `better-all`, `lru-cache` or other libraries just because a
  rule mentions them. Use the library only if it is already a project
  dependency and the coordinator approved the change. The upstream SWR rule
  was removed because this project does not use SWR.
- Performance changes must preserve recording reliability, accessibility and
  the review-editor contracts. Never optimise by dropping error handling,
  weakening tests or changing timing semantics on camera/playback paths.

## When to apply

- Writing or refactoring React components and hooks in `apps/web`.
- Reviewing a change for unnecessary re-renders, waterfalls, bundle growth or
  expensive rendering.
- Investigating a measured front-end performance problem. Measure first; do not
  apply micro-optimisations speculatively.

## Rule categories by priority

| Priority | Category | Impact | Prefix | Notes for this project |
| --- | --- | --- | --- | --- |
| 1 | Eliminating Waterfalls | CRITICAL | `async-` | Applies to client fetches; `async-api-routes` was removed (Next.js-only). |
| 2 | Bundle Size Optimization | CRITICAL | `bundle-` | Vite already code-splits; translate `next/dynamic` examples to `React.lazy`. |
| 3 | Client-Side Data Fetching | MEDIUM-HIGH | `client-` | Use the existing query/refetch patterns; do not add SWR unless already present. |
| 4 | Re-render Optimization | MEDIUM | `rerender-` | Highest-value React guidance for the review editor. |
| 5 | Rendering Performance | MEDIUM | `rendering-` | Hydration rules removed; `rendering-activity` requires React 19. |
| 6 | JavaScript Performance | LOW-MEDIUM | `js-` | Apply only to measured hot paths. |
| 7 | Advanced Patterns | LOW | `advanced-` | Use when the pattern is already used in the codebase. |

Removed upstream categories: `server-*` (RSC/server-side performance) and
`rendering-hydration-*` (SSR hydration). They do not apply to this Vite SPA and
are intentionally absent.

## Retained rules

### Eliminating waterfalls (`async-`)

`async-cheap-condition-before-await`, `async-defer-await`, `async-dependencies`,
`async-parallel`, `async-suspense-boundaries`.

### Bundle size (`bundle-`)

`bundle-analyzable-paths`, `bundle-barrel-imports`, `bundle-conditional`,
`bundle-defer-third-party`, `bundle-dynamic-imports`, `bundle-preload`.

### Client-side data fetching (`client-`)

`client-event-listeners`, `client-localstorage-schema`,
`client-passive-event-listeners`.

### Re-render optimization (`rerender-`)

`rerender-defer-reads`, `rerender-dependencies`, `rerender-derived-state`,
`rerender-derived-state-no-effect`, `rerender-functional-setstate`,
`rerender-lazy-state-init`, `rerender-memo`, `rerender-memo-with-default-value`,
`rerender-move-effect-to-event`, `rerender-no-inline-components`,
`rerender-simple-expression-in-memo`, `rerender-split-combined-hooks`,
`rerender-transitions`, `rerender-use-deferred-value`,
`rerender-use-ref-transient-values`.

### Rendering performance (`rendering-`)

`rendering-activity`, `rendering-animate-svg-wrapper`,
`rendering-conditional-render`, `rendering-content-visibility`,
`rendering-hoist-jsx`, `rendering-resource-hints`,
`rendering-script-defer-async`, `rendering-svg-precision`,
`rendering-usetransition-loading`.

### JavaScript performance (`js-`)

`js-batch-dom-css`, `js-cache-function-results`, `js-cache-property-access`,
`js-cache-storage`, `js-combine-iterations`, `js-early-exit`,
`js-flatmap-filter`, `js-hoist-regexp`, `js-index-maps`, `js-length-check-first`,
`js-min-max-loop`, `js-request-idle-callback`, `js-set-map-lookups`,
`js-tosorted-immutable`.

### Advanced patterns (`advanced-`)

`advanced-effect-event-deps`, `advanced-event-handler-refs`,
`advanced-init-once`, `advanced-use-latest`.

## How to use

Read only the rule files relevant to the change. Each file contains a short
explanation, an incorrect example, a correct example and impact notes. When an
upstream example uses Next.js, rewrite it for Vite before applying it. Report
which rules you applied and any rule you deliberately skipped.
