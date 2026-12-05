## 2026-12-05 — Idle chats with unlanded work are parked so they stop holding repository slots

- A chat idle for 12 hours (configurable under Settings → Threads → Auto-settle) with unlanded work is copied, including uncommitted and untracked files, to a private repository on the host, verified, then settled so the next run can start. Its worktree stays on disk.
- Failed saves, a failing tracker handoff command, or a wake during the save keep the chat and its files as they were and are logged with a reason.
