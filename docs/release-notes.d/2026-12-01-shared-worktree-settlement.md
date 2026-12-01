## 2026-12-01 — Chats sharing a worktree settle without stranding its work

- A chat that shares its worktree with another active chat, such as one it launched with
  `create_threads`, now settles on its own instead of staying active forever. The last active chat
  in that worktree keeps its unmerged work in view and gets its pull request, and the "run when the
  thread settles" action waits for it, so it never runs under a chat still working there.
