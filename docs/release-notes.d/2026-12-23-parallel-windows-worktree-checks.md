## 2026-12-23 — Windows checks worktree files in parallel

- On Windows, checking a worktree's files and removing leftover dependency folders now work on many files at once instead of one at a time. They slow down when the disk is busy, and checks running at the same time share one limit, so several worktrees do not overload the computer. A check that stops now says whether it ran out of time or could not run, and what to do about it.
