## 2026-12-21 — Clearer worktree recovery and safer branch names

- If another worktree is using a missing checkout's branch, CodeShip now explains the conflict and keeps the original error visible.
- Sending a message after an idle period or resuming a held queue in the app retries recovery. Background activity and agent queue resumes respect a previous failure.
- New worktrees avoid generated branch names that would prevent another active thread from restoring its checkout. If CodeShip cannot check the other threads' branches, or a custom name conflicts with one, the worktree keeps its temporary branch.
