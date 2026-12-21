## 2026-12-15 — Maintenance: worktree release tests no longer hang on a slow machine

- For people who work on T3.CodeShip: the tests that hold a new checkout's background index refresh used to hang for two minutes when Git's first refresh was slow, as on a busy Windows runner, or when the refresh failed before its copy. They now always reach that background refresh, and when a refresh ends early the test fails at once and names the step it never reached.
