---
title: Avoid Barrel File Imports
impact: CRITICAL
impactDescription: 200-800ms import cost, slow builds
tags: bundle, imports, tree-shaking, barrel-files, performance
---

## Avoid Barrel File Imports

Import directly from source files instead of barrel files to avoid loading
thousands of unused modules. A **barrel file** re-exports many modules from one
entry point (for example an `index.ts` with `export * from './module'`).

Popular icon and component libraries can have thousands of re-exports. Deep
imports reduce the module graph, but TypeScript support varies.

**Incorrect (imports the whole library):**

```tsx
import { Check, X, Menu } from 'lucide-react'
```

**Correct (direct subpath, after verifying types):**

```tsx
import Check from 'lucide-react/dist/esm/icons/check'
```

> **TypeScript warning:** some libraries (notably `lucide-react`) may not ship
> types for deep import paths, which resolves to implicit `any` under `strict`.
> Verify the subpath exports types before using it; otherwise keep the named
> import and rely on Vite/Rollup tree-shaking.

In this project, import shared primitives from their concrete files under
`apps/web/src/components/ui` rather than a new barrel. Do not add a package
optimizer or a Next.js `optimizePackageImports` setting; there is no Next.js.
Measure the bundle before and after a change (`bun run build`) instead of
assuming a win.

Reference: [Vite features](https://vite.dev/guide/features.html)
