## 2026-12-10 — Worktree recovery respects held releases and retried forks

- Starting a turn no longer recreates a worktree whose release record is held for recovery; the thread stops with a message instead, and the worktree's lock and files stay as they were.
- Forking a thread whose worktree is waiting to be released now checks that the folder still holds that thread's Git checkout, and refuses the fork when it does not.
- Retrying a fork whose first attempt went through returns that fork again, even if the source thread's worktree was released in between.
