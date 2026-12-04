## 2026-12-04 — Automatic update says what held it

- When the automatic update stops waiting for background work after the grace period, its log now names the threads and work that held it.
- Tests cover that a release published during the idle wait is the one installed.
