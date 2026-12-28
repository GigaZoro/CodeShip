## 2026-12-27 — Worktree handoffs and status checks below Full access skip repository hooks

- Threads running below Full access no longer execute Git repository hooks during worktree handoff fetch, creation, rollback, post-handoff status refresh, or worktree status checks. The thread's access is read as each Git command starts, so work still waiting when a thread leaves Full access runs no hooks either (backported and extended from upstream T3 Code `b2b382bec757`).
