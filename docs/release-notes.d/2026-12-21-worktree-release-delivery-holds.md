## 2026-12-21 — Finished chats' worktrees no longer wait forever in the release queue

- A worktree release no longer waits on a durable effect that already failed. A failed effect is final, so only pending and running effects hold a release now.
- A task started with `mode: "wait"` no longer holds its parent's worktree release when the wait returned its result just before the parent's task row recorded it. If the result's delivery is not settled when the wait returns, the task switches to normal delivery, even when the parent's run has already ended. The parent may see such a result twice, but never loses it, and the release can proceed.
