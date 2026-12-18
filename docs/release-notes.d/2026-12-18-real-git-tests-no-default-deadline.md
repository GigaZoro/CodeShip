## 2026-12-18 — Real Git tests no longer race Git's 30-second default time limit

- Tests that run real Git through the worktree release and provider start paths no longer use Git's 30-second default time limit, so a busy Windows runner (for example one installing an antivirus update) can no longer fail them on that limit. CodeShip itself keeps the same time limit for Git.
