## 2026-12-04 — Worktree release ignores a zero-filled commit message

- A worktree whose `COMMIT_EDITMSG` a power cut left filled with NUL bytes, or holding only whitespace, no longer holds its release as an unpreserved commit message. A file with real text still does.
