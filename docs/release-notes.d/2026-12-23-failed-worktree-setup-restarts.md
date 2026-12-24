## 2026-12-23 — Chats stuck after a failed worktree setup start again

- When a chat's worktree could not be set up, for example because the disk was full, a message from an agent now sets it up again, and so does an agent resuming the chat's queue or sending one of its waiting messages now. The messages that were waiting follow in order. Before, they waited until you pressed Retry.
- Setting the worktree up again takes a repository slot. When none is free, an agent's message waits for one and starts by itself; an agent's resume is refused and told to send a message instead.
- Your own message in such a chat still waits for you to press Retry, and a setup you cancel or stop stays that way until you start it again. A setup you cancelled before this update can start again when an agent sends the chat work.
