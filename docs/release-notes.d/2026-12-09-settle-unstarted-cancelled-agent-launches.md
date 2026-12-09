## 2026-12-09 — Auto-settle never-started cancelled agent launches on sweep and `t3_queue` cancel

- Agent-started and scheduled threads whose initial queued run was cancelled before starting (`status: "cancelled"`, `latestRunStartedAt: null`, zero executed runs, zero turn items) now auto-settle with reason `cancelled_before_start` after a 5-minute grace window without triggering unmerged-work holds, releasing their live worktree ownership hold while preserving the recorded worktree path.
- `t3_queue(action="cancel")` now accepts `settleIfUnstarted` (defaulting to `true` for agent callers, `false` for human UI cancels) to atomically cancel and settle a never-started launched thread under the thread lock, returning `{ sequence, cancelled, settled }`.
- Human-started drafts and threads that executed at least one run before a later cancellation remain untouched.
