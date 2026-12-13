## 2026-12-13 — Remote landing worktree cleanup and failure guidance

- Remote landings clean up abandoned worktrees and leave temporary checkouts out of overlap reports.
- A remote landing that rebases and then fails its check or push no longer leaves its temporary worktree and branch on the host.
- When a remote landing loses its connection or exits without a result, the message explains how to check whether it landed before retrying locally.
