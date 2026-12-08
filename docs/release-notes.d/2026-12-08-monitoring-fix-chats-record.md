## 2026-12-08 — Record Monitoring fix chats

- Monitoring now records each chat started from **Fix root cause** with its weak point, scope, start time, analyzer version, and display snapshot, and exposes them through `monitoring.listFixChats` with live chat status joined on read.
- Existing `monitoring-fix:` chats are backfilled automatically on startup.
