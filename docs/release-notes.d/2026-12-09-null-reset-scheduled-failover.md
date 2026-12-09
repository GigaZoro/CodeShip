## 2026-12-09 — Zero-work scheduled runs fail over across providers even without a reset time

- When a zero-work scheduled task run hits a provider usage limit that reports no reset time (such as a ChatGPT/Codex sharing limit), recovery now evaluates same-provider failover and the task's saved `fallbackModelSelections` across providers instead of stopping with `no_actionable_reset`.
- Workspace preparation items (`Preparing workspace`) are no longer counted as completed agent work when checking whether a stopped run did zero work.
