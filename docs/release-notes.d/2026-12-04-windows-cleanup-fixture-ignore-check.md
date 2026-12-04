## 2026-12-04 — Faster Windows cleanup fixture check

- The Windows landing gate checks the cleanup fixture’s ignored directories directly, avoiding an extra full checkout scan before release verification.
