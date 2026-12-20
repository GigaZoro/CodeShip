## 2026-12-20 — Distinguish deliberate test failures from broken checks

- An agent reproducing a bug in one Vitest file can declare the exact assertion it expects to fail. CodeShip keeps the real exit code and leaves a confirmed reproduction out of repeated failure warnings.
- A different failure or an unexpected pass still gets your attention. Required checks stay mandatory, and verifying a fix takes a separate passing run.
