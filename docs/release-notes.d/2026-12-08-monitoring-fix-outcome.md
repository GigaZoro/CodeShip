## 2026-12-08 — Compute honest before/after counts for Monitoring fix chats

- Monitoring now provides `monitoring.fixOutcome`, recomputing an excluded 28-day baseline (preceding the clicked window and cut off at earlier fixes) and post-fix counts (chats created after the fix chat settled) on read.
- Excludes fix chats and their delegated children from both windows, reports unanalyzed/reopened/deleted integrity counts, holds results while in-scope chats are unanalyzed, and flags analyzer version changes.
