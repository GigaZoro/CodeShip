## 2026-12-21 — Finished chats' worktrees no longer wait forever in the release queue

- A worktree release no longer waits on a durable effect that already failed. A failed effect is final, so only pending and running effects hold a release now.
- A task started with `mode: "wait"` no longer holds its parent's worktree release. The child's run can finish before the parent's task row records the result, and a wait that returned at that moment marked nothing as received. The wait now ends only once the parent's row has the result, so its read marks the result as received. A wait that ends any other way switches its task to normal delivery, even after the parent's run has ended: on a timeout, an interrupted call, or a read that marked nothing. A failed switch is retried.
