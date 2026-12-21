## 2026-12-19 — Finished delegators' tasks no longer hold repository slots forever

- An idle subagent or side chat in its parent's worktree no longer keeps a repository slot for that worktree's work once the parent is settled or parked, for example a pinned brainstorm chat whose parent was parked. Its parent's work stays where parking saved it.
- A delegated task with its own unmerged worktree is now parked after the idle delay once the chat that delegated it is settled, archived or deleted, instead of holding its repository slot until someone settles it by hand. A task delegated from another machine is still never parked.
