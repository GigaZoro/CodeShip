## 2026-12-09 — `orchestrator_capabilities` marks accounts usage-limited from exhausted meters before the first refusal

- `orchestrator_capabilities` now refreshes stale usage readings for runnable accounts (bounded to 5s when `usage: true` is omitted) before computing `usageLimited` and `limitedUntil`, so exhausted weekly meters mark an account limited before a doomed launch is refused.
- Multi-pool Antigravity accounts whose advertised models are all exhausted now report `usageLimited: true` with the earliest pool reset time and `usage.usageAllowed: false`, and subscription accounts whose provider reports `usageAllowed: false` with no meters are also marked `usageLimited: true`.
