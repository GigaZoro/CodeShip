## 2026-12-21 — Clearer worktree recovery and safer branch names

- If another worktree is using a missing checkout's branch, CodeShip now explains the conflict and keeps the original error visible.
- Sending a message after an idle period or resuming a held queue in the app retries recovery. Background activity and agent queue resumes respect a previous failure, and an agent resuming the queue keeps the retry your own message or Resume already allowed.
- CodeShip checks other active threads' branches before creating a temporary branch and again before renaming it. If the first check fails, setup stops before checkout. If the second check fails or a custom name conflicts, the worktree keeps its temporary branch.
