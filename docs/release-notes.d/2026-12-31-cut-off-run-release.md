## 2026-12-31 — Worktrees of failed and stopped runs are released once their chat is settled

- When a chat's last run failed, was cancelled or was interrupted, settling the chat now lets its finished worktree be released. Before, only a completed run counted, so these worktrees stayed on disk for good. A helper that stopped this way counts too, once its parent received its result.
- While the chat is open, parked or reopened, the worktree stays, because the run may still be retried. `t3 thread release-worktree` now refuses such a request and says to settle the chat first.
