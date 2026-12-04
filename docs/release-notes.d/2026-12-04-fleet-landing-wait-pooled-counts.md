## 2026-12-04 — Fleet landing wait pools exact counts

- Repository cap tuning now decides from counts of landing-turn waits per threshold (2, 10, 30 and 60 minutes) that linked machines add together, instead of a median of each machine's median. A fast machine and a slow one no longer hide each other's long waits.
- `capacity.landingWaitForTurnByRepo` in `orchestrator_capabilities` reports those counts in place of `p50Ms`.
