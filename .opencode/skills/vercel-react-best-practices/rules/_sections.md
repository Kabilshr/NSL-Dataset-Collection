# Sections (React + Vite subset)

This local adaptation removes the upstream server/RSC and SSR-hydration
categories. The section ID is the filename prefix.

## 1. Eliminating Waterfalls (async)

**Impact:** CRITICAL
**Description:** Sequential awaits add latency. Remove independent waterfalls.

## 2. Bundle Size Optimization (bundle)

**Impact:** CRITICAL
**Description:** Reduce initial chunks and defer heavy or non-critical code.

## 3. Client-Side Data Fetching (client)

**Impact:** MEDIUM-HIGH
**Description:** Deduplicate listeners and work with the existing data layer.
Do not add SWR; the upstream SWR rule was removed.

## 4. Re-render Optimization (rerender)

**Impact:** MEDIUM
**Description:** Reduce unnecessary re-renders and unstable dependencies.

## 5. Rendering Performance (rendering)

**Impact:** MEDIUM
**Description:** Reduce browser rendering work. Hydration rules were removed.

## 6. JavaScript Performance (js)

**Impact:** LOW-MEDIUM
**Description:** Micro-optimisations for measured hot paths.

## 7. Advanced Patterns (advanced)

**Impact:** LOW
**Description:** Patterns for specific cases; use only where already justified.
