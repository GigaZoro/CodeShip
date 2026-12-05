## 2026-12-06 — Settling counts checks run through pnpm exec or npx

- A test or check started with `pnpm exec`, `npx` or a similar package runner now counts as verification. Before, the settle gate skipped such a passing run and refused the chat over an older failed one.
