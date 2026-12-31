## 2026-12-31 — Worktrees of failed and stopped runs are released once their chat is settled

- When a chat's last run failed, was cancelled or was interrupted, settling the chat now lets its finished worktree be released. Before, only a completed run counted, so these worktrees stayed on disk for good. A helper that stopped this way counts too, once it is settled itself and its parent received its result.
- While the chat is open, parked or reopened, the worktree stays, because the run may still be retried. `t3 thread release-worktree` now refuses such a request, names the chat and says what to do first. It also refuses the stopped run of a helper that another machine started, because that machine confirms only a completed run.
- `t3 thread release-worktree` now takes the run the chat shows as its latest. Before, a chat whose last message was removed or handed to the running turn before it started could not release its worktree.
