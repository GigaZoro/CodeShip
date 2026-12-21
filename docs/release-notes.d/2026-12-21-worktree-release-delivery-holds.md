## 2026-12-21 — Finished chats' worktrees no longer wait forever in the release queue

- A worktree release no longer waits on a durable effect that already failed. A failed effect is final, so only pending and running effects hold a release now.
- A task started with `mode: "wait"` no longer holds its parent's worktree release when the wait returned its result just before the parent's task row recorded it. The wait now acknowledges the result once the row settles. Any such result still undecided when the parent's run ends, or found by startup recovery, is settled then, so the queue drains.
