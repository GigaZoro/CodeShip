## 2026-12-29 — Monotonic busy retries and in-memory temp storage for failure CLI commands

- `t3 report-failure` (`--audit`, `--summary`, and stdin reporting) and `t3 failure-receipts` now disable SQLite's built-in busy timeout and retry `SQLITE_BUSY` lock contention against a monotonic `performance.now()` 5-second deadline, preventing OS background timer coalescing from stretching lock waits past relay timeouts.
- Failure ledger CLI commands now set `PRAGMA temp_store = MEMORY` on opened handles so read-only audits and receipt reads do not fail with `SQLITE_FULL` when disk space is low.
