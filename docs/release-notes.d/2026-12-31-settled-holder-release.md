## 2026-12-31 — Finished worktrees no longer wait on a settled chat

- A finished worktree is now released when the chat holding its helper or command result was settled after that result came in. Before, it stayed on disk for good if that chat's last read was cut off, because a settled chat never runs again.
- Results still on their way, parked chats and chats that settled before the result keep the worktree, as before. The result stays readable when you reopen the chat.
