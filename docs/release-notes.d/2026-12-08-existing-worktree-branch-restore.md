## 2026-12-08 — Existing-worktree threads keep their branch and recover if removed

- Launching a thread into an existing Git worktree without naming a branch now records the worktree's checked-out branch instead of leaving it blank, so follow-up turns restore the same branch if the checkout is later removed.
- Threads already bound to a managed worktree with no recorded branch (or a detached HEAD) now recreate the checkout from the project's base commit when missing or left with leftover folders, while still honoring release receipts, read-only guards, and refusing to fabricate unmanaged directories.
