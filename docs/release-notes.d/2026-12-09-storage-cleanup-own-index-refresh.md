## 2026-12-09 — Storage cleanup no longer mistakes a new checkout's index refresh for a Git lock

- Storage cleanup waits for the server's own background index refresh of a newly created worktree before checking `index.lock`, so a just-created checkout is no longer reported as "Git index is locked" while that refresh swaps its index in.
