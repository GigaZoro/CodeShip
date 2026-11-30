## 2026-12-01 — Agents stop starting duplicate work and children in removed worktrees

- `delegate_task` and `t3_thread_launch` take an optional `scopeKey` naming the work, such as a work item id. While a task or open thread with that key is still running, the agent gets it back (marked `existingForScopeKey`) instead of a second one; two launches for the same key at the same moment start only one.
- `delegate_task` and `create_threads` refuse to start a child in, or from, the caller's worktree once that worktree has been removed, instead of creating a thread bound to a folder that no longer exists.
- On macOS, releasing a finished worktree no longer fails when the system prints a harmless `child setpgid` warning while Git runs.
