## 2026-12-09 — Codex OAuth refresh failures now fail over with a short cooldown

- When a managed Codex ChatGPT session fails to open because OAuth token renewal fails or times out before any agent work starts, T3.CodeShip now classifies the error as a transient refresh failure (`auth_refresh_failed`) instead of leaving the run stranded without failover.
- Zero-work runs that fail during OAuth refresh automatically fail over to another eligible same-provider account or to the scheduled task's `fallbackModelSelections`, while keeping the account authenticated instead of permanently signing it out.
- Account routing applies a short 5-minute cooldown to an account after an OAuth refresh failure so consecutive scheduled runs skip the failing account until the transient outage passes.
