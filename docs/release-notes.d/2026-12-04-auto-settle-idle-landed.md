## 2026-12-04 — Finished threads settle after a few idle hours

- A finished thread in a worktree now settles on its own after 3 idle hours once its work is on the default branch (by commit or by content, so rebased and squash-merged work counts) or it has no changes. Threads with uncommitted or unlanded work stay, and no pull request is opened for them.
- Change or turn off the hours under Settings, Threads, "Auto-settle finished threads whose work landed". The older "days of inactivity" rule is unchanged.
