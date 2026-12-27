## 2026-12-27 — Scheduled tasks that need no new worktree

- An agent can now schedule a task to run in the project's own checkout, or move an existing task there. Such a run needs no room for a new worktree, so a task that only reads or reviews keeps running on a nearly full disk. New tasks still get their own worktree unless the agent asks for this.
