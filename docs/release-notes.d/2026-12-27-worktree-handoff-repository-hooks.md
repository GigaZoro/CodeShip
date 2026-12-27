## 2026-12-27 — Worktree handoffs below Full access skip repository hooks

- Threads running below Full access no longer execute Git repository hooks during worktree handoff fetch, creation, or rollback (backported from upstream T3 Code `b2b382bec757`).
