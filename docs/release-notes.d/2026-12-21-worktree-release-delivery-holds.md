## 2026-12-21 — Finished chats' worktrees no longer wait forever in the release queue

- A worktree release no longer waits on a durable effect that already failed. A failed effect is final, so only pending and running effects hold a release now.
- A task started with `mode: "wait"` no longer holds its parent's worktree release when the wait returned its result just before the parent's task row recorded it. Every wait now switches its task to normal delivery when it ends, even when the parent's run has already ended. A result the wait recorded as received is not sent again. Any other result is delivered, so the parent may see it twice, but the release can proceed. A failed switch is retried.
