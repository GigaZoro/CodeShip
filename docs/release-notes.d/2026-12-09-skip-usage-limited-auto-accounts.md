## 2026-12-09 — Scheduled Auto runs stop repeating usage-limited accounts

- Scheduled Auto runs now keep usage-limit refusals across occurrences even when a provider rejects before prompt send or reports a stale/missing reset time, falling back to a bounded cooldown and moving to another account or model pool with room.
- Scheduled Auto tasks (including tasks continuing an existing Auto thread) skip occurrences cleanly as usage-limited when every eligible Auto route is out of usage, even when the next reset time is unknown, and no longer prematurely probe and lift fresh refusals within an hour.
- Added a per-account gauge (`t3_scheduled_consecutive_limited_starts`) and warning log when consecutive scheduled runs fail with a usage limit.
