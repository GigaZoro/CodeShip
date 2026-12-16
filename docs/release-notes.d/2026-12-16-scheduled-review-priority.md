## 2026-12-16 — Scheduled reviews get the next available seat

- When a scheduled review marked as a drain has to wait, new implementation work leaves it the next free seat on that machine. Memory and live-run limits still apply.
- Run history shows when a check found no work, even on a full machine. It also distinguishes a full machine, a reserved seat and failing checks on main from a repository at its concurrency limit.
