## 2026-12-20 — Web UI gates: shared fixture states and render-count budget

- Added a shared web UI fixture-state module (`apps/web/test/uiFixtureStates.tsx`) covering six canonical workspace states (`idle`, `working`, `failure`, `needs-you`, `notice-overflow`, and `calm`) in both light and dark themes, built on the browser render helper and used by the render scenarios.
- Added a 300-row sidebar single-thread update scenario (`app-sidebar-300-row-update`) to the web render suite so sidebar row isolation regressions are caught before landing.
- Extended `scripts/render-metrics.ts check` (and `vp run check:changed`) to enforce component render-count budgets alongside commit-count budgets against `apps/web/test/render-baseline.json`.
