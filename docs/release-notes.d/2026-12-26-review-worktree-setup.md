## 2026-12-26 — Worktree reviews wait for setup

- Reviewers on this machine or a linked machine wait for setup to succeed at the requested commit. If setup fails or its result is unknown, the parent gets a failure before the reviewer starts.
- Restoring a missing review checkout uses the original commit and checks permission before running setup again.
