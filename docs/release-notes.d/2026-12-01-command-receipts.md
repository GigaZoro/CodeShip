## 2026-12-01 — Command receipts for t3_command_run

- Every `t3_command_run` command now leaves a receipt the server writes itself: the command, its folder, the git checkout and commit it started at, its exit code, and the SHA-256 of the last output its end reported. The new `t3_command_receipts` tool lists a thread's receipts, newest first, so a test or build result can be cited from the record instead of the agent's own summary.
