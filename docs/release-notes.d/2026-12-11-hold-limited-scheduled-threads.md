## 2026-12-11 — Timed tasks respect chat account limits

- When a timed task continues a chat whose account is out of usage, it can use an eligible fallback account with room. If all eligible accounts are limited and a reset is known, the task skips that occurrence and shows the reset in run history. Interval schedules keep their usual cadence.
