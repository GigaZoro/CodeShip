## 2026-12-03 — Background service waits for a slow Windows start-time check

- On Windows, the background service no longer treats the T3 home as still taken when PowerShell is slow to report whether an older server's process ID now belongs to another program. It now waits as long as server startup does for that check.
