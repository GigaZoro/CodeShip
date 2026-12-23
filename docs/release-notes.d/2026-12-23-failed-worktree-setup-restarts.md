## 2026-12-23 — Chats stuck after a failed worktree setup start again

- When a chat's worktree could not be set up, for example because the disk was full, a message from an agent now sets it up again. The messages that were waiting follow in order. Before, they waited until you pressed Retry.
- Your own message in such a chat still waits for you to press Retry, and a setup you cancelled or stopped stays that way until you start it again.
