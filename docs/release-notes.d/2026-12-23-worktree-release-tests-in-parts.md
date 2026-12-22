## 2026-12-23 — A slow Windows runner no longer times out the worktree release tests

- Three tests of releasing a finished checkout each ran up to 460 Git commands in a row. On a test machine that was busy with its own updates, one of them passed the two-minute limit and held up an unrelated change. They are now smaller tests that check the same things, so one slow stretch no longer fails them.
