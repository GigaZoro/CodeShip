## 2026-12-08 — Resolve saved fallbacks across enabled provider accounts and record unresolved fallbacks

- When a saved scheduled-task or settings fallback names a disabled, signed-out, or removed account, CodeShip now searches the same model across other enabled accounts of that provider in failover order instead of dropping the fallback, and translates legacy Antigravity `thinking_level` options to `thought_level`.
- Scheduled task runs now record any saved fallback that resolves to no eligible account (with its reason) on both started and usage-limited skipped runs, and surface it in run history across web and mobile.
