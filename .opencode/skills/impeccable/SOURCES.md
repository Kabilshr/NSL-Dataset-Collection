# Source

- Upstream: https://github.com/pbakaus/impeccable
- Path: `.opencode/skills/impeccable`
- Pinned revision: `bc91dceb9443dfa14e8c2f4b1e50cfeb30a8d382` (2026-12-11)
- License: Apache-2.0 (`THIRD-PARTY-LICENSES/impeccable-APACHE-2.0.txt`)

## Local adaptation

- Installed `SKILL.md` and `reference/` only. The upstream `scripts/` launcher,
  engine checksums and browser-live runtime were **not** installed: they execute
  a platform binary or open a local browser session and are not needed for this
  repository's design review. Do not run `npx impeccable install`.
- Because the launcher is absent, follow the skill's documented fallback: read
  this project's existing design docs directly (`docs/COMPONENTS.md`,
  `nsl-collection-ux`) and use the repository's Bun/Playwright commands for
  evidence instead of `scripts/impeccable` screenshots.
- Project constraints (dark research tool, no marketing redesign, no new
  dependencies) take precedence where the upstream skill is broader.
