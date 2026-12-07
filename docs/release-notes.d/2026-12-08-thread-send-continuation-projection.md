## 2026-12-08 — Resuming a stopped chat with `t3_thread_send` succeeds cleanly

- Calling `t3_thread_send` with `continuationOfRunId` to resume a stopped run or recover a stalled run now recognizes the projected `"Resumed thread"` notification item instead of failing with `without a durable run projection` after starting the resumed run.
