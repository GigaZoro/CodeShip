## 2026-12-01 — Monitoring counts compaction time as time lost

- Monitoring now counts the time a chat spends compacting its context as time lost, so "Context compacted" chats are ranked by the minutes they lost instead of showing none. Chats already analyzed are analyzed again.
- OpenCode: an automatic compaction in the middle of a turn no longer reports the whole turn as its duration.
