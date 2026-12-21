## 2026-12-21 — Parallel Windows worktree inspection and stage removal

- Parallelized the Windows NTFS worktree inspection and dependency-stage removal walker with bounded I/O concurrency, host-wide worker sharing, latency backoff, and relative handle-anchored opens (`NtOpenFile` + handle enumeration) so full worktree dependency trees finish within budget on loaded Windows hosts.
- Streamed live progress and final throughput (`entries/s`) into worktree setup output on the shared heartbeat channel and unified Windows scan budgets around the shared setup step limit.
