## 2026-12-28 — Finished chats' worktrees free their space

- Worktrees of finished chats stayed on disk for small reasons: leftover build files, an old release request that could never pass, a last run that failed, or a setup from an older version. These no longer keep them. Uncommitted work, private files such as `.env` and any other ignored file still do.
- A project can name its build files with `buildOutput` in `t3.json`, so cleanup knows it may delete them.
