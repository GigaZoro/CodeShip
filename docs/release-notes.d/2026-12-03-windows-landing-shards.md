## 2026-12-03 — Parallel Windows landing checks

- Windows landing checks distribute selected Vitest files across eight runners and stop sibling jobs on failure.
- Landing records identify failing Windows steps, worker startup retries and tracked Cursor cleanup failures.
