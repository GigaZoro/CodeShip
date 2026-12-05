## 2026-12-05 — Worktree setup recovers from a reused process id

- Setting up a worktree again after an interrupted setup no longer reports "Another worktree setup is running" when an unrelated program has since taken the old process id.
