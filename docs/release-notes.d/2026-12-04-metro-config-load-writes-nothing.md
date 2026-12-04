## 2026-12-04 — Faster checks for changes outside the mobile app

- For people who work on T3.CodeShip: loading the mobile app's Metro config no longer writes files for knip and tests. `vp run check:changed` generates the mobile modules (`vp run generate:metro` in `apps/mobile`) only when a change or a new checkout needs them, so server-only and web-only runs skip that step.
