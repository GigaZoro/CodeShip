## 2026-12-21 — Diagnose in-use worktree branches and let human return compactions retry

- Worktree recovery now reports when a missing checkout's branch is already checked out in another worktree instead of wrapping it as a generic recreate failure and retrying into `circuit_open`.
- Automatic runs whose recovery trips the breaker settle with that failure instead of retrying into `circuit_open`, while human-triggered on-return `/compact` turns count as explicit retries.
- Generated thread branch renames avoid branch names still owned by other unsettled threads in the same project.
