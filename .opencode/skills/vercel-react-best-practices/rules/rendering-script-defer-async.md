---
title: Use defer or async on Script Tags
impact: HIGH
impactDescription: eliminates render-blocking
tags: rendering, script, defer, async, performance
---

## Use defer or async on Script Tags

**Impact: HIGH (eliminates render-blocking)**

Script tags without `defer` or `async` block HTML parsing while the script
downloads and executes. This delays First Contentful Paint and Time to
Interactive.

- **`defer`**: downloads in parallel, executes after HTML parsing, preserves order.
- **`async`**: downloads in parallel, executes as soon as ready, no order guarantee.

Vite injects the app entry as a module script, which is deferred by default.
Any additional script in `apps/web/index.html` must be local and should use
`defer` (or `async` only when order does not matter).

**Incorrect (render-blocking, remote):**

```html
<script src="https://cdn.example.com/widget.js"></script>
<script src="/scripts/local-helper.js"></script>
```

**Correct (local, non-blocking):**

```html
<script src="/scripts/local-helper.js" defer></script>
```

Do not add remote scripts, `next/script` or CDN dependencies. The app must work
offline after setup.
