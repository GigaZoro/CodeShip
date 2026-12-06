## 2026-12-06 — Landing refuses a missing release note at once

- Maintainers: `land` now stops with `release-notes-failed` before it queues for a check slot when the commit lacks its release note fragment or edits `docs/release-notes.md`, instead of finding out after the wait. The ship skill also asks for `vp run knip:check` before landing a change that adds or removes exports. No change to the app.
- Maintainers: `check:changed` now gives each `node --test` step the same per-file time limit as the Vitest step, so a loaded machine running the script tests one at a time no longer kills a landing's script tests at 900 seconds.
