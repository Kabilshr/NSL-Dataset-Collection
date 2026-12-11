---
title: Prefer Statically Analyzable Paths
impact: HIGH
impactDescription: avoids accidental broad bundles
tags: bundle, vite, rollup, esbuild, path
---

## Prefer Statically Analyzable Paths

Build tools work best when import paths are obvious at build time. Hiding the
real path inside a variable or composing it too dynamically forces the bundler
to include a broad set of possible files or emit a warning.

Prefer explicit maps or literal paths so the set of reachable modules stays
narrow and predictable. The same rule applies to route-level dynamic imports.

### Import Paths

**Incorrect (the bundler cannot tell what may be imported):**

```ts
const PAGE_MODULES = {
  home: './pages/home',
  settings: './pages/settings',
} as const

const Page = await import(PAGE_MODULES[pageName])
```

**Correct (explicit map of allowed modules):**

```ts
const PAGE_MODULES = {
  home: () => import('./pages/home'),
  settings: () => import('./pages/settings'),
} as const

const Page = await PAGE_MODULES[pageName]()
```

### File-System Paths

**Incorrect (a two-value enum still hides the final path):**

```ts
const baseDir = path.join(process.cwd(), 'content/' + contentKind)
```

**Correct (make each final path literal at the callsite):**

```ts
const baseDir =
  kind === ContentKind.Blog
    ? path.join(process.cwd(), 'content/blog')
    : path.join(process.cwd(), 'content/docs')
```

This project is a Vite SPA with lazy routes; use explicit dynamic imports for
routes and keep assets under the app's known roots. Do not add Next.js output
tracing or bundler plugins for this rule.

Reference: [Vite features](https://vite.dev/guide/features.html), [Rollup dynamic import vars](https://www.npmjs.com/package/@rollup/plugin-dynamic-import-vars)
