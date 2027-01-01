## 2027-01-01 — Pinned-Node TypeScript load smoke guard for landing scripts

- Maintainers: Added `.github/scripts/landing-turn.load.test.cjs` and `.github/scripts/landing-scripts.testkit.cjs` (shared with `.github/scripts/landing-turn.repo.testkit.cjs`) so `check:changed` verifies on the pinned Node runtime that landing scripts and every relative `.ts`/`.cjs`/`.mjs`/`.mts` module they load parse and import without non-erasable TypeScript syntax or top-level await regressions. No change to the app.
