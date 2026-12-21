## 2026-12-21 — Parallel Windows worktree inspection and stage removal

- Parallelized the Windows NTFS worktree inspection and dependency-stage removal walker with per-worker depth-first work-stealing queues, enforceable cross-process worker permits, open-latency backoff, and handle-anchored relative opens (`NtOpenFile` + handle enumeration).
- Streamed live progress diagnostics (entries, throughput, worker count, peak concurrent opens, open directories, queue depth, open latency, CPU time, and projected overrun) and final `entries/s` summaries into worktree setup output on the shared heartbeat channel, and unified Windows scan budgets around the shared setup step and total deadlines.
