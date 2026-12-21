## 2026-12-19 — `check:changed` keeps passed test groups from a killed run

- `check:changed` now shares the test groups that passed every 15 seconds while its tests run, instead of only after the test step ends. A run that is killed, or whose machine restarts, keeps those groups, and the next run replays them instead of running them again. A change to the test inputs during the run still keeps that run's results out of the shared cache.
- When a publish fails, the summary names it, and later runs rerun those groups. Landing records now count test cache hits and misses and measure the publish time as the `testCachePublish` phase.
