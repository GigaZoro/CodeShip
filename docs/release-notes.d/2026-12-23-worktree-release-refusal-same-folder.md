## 2026-12-23 — A refused worktree release names the same folder every time

- When several ignored folders in a checkout could not be saved, `release-worktree --save-ignored` named whichever one it had reached first, so a retry could point at a different folder. It now names the same one until you deal with it. The tests that check these messages also pass on macOS again.
