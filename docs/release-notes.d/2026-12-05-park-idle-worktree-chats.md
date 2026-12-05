## 2026-12-05 — Idle worktree chats are parked so they stop holding repository slots

- A chat with its own worktree that is still open after 12 idle hours (configurable under Settings → Threads → Auto-settle) is settled as parked, so the next run can start. Its branch's latest commit is recorded in the repository, and its folder, uncommitted files and staged changes stay as they are.
- A failing tracker handoff command, a commit that cannot be recorded, or a wake while parking leave the chat open and log the reason.
- Typing in a terminal, starting work, switching branches, restoring a checkpoint or unarchiving a chat in that folder while it is being parked leaves the chat open. A parked chat keeps its idle terminals.
- Storage cleanup keeps the worktree of a chat you un-settled until that chat runs again.
