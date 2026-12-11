---
title: Defer Non-Critical Third-Party Libraries
impact: MEDIUM
impactDescription: keeps non-critical code out of the initial chunk
tags: bundle, third-party, analytics, defer
---

## Defer Non-Critical Third-Party Libraries

Analytics, logging and error reporting should not block the first render. Load
them after the app is interactive with a dynamic `import()`, never as a static
top-level import.

**Incorrect (bundled into the initial chunk):**

```tsx
import { startAnalytics } from './analytics'

startAnalytics()
```

**Correct (loaded after interaction):**

```tsx
useEffect(() => {
  let cancelled = false
  void import('./analytics').then(({ startAnalytics }) => {
    if (!cancelled) startAnalytics()
  })
  return () => {
    cancelled = true
  }
}, [])
```

This project is offline-first and has no analytics, CDN or external tracking
dependency. Do not add one. If a future local-only telemetry module is added,
defer it this way and document that it never uploads participant data.
