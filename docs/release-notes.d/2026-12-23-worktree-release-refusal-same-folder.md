## 2026-12-23 — A refused worktree release names the same file or folder every time

- When several ignored files, folders, links or saved caches in a checkout could not be saved, `release-worktree --save-ignored` named whichever one it had reached first, so a retry could point at a different one. It now names the same one until you deal with it.
- When a file or folder would need a group your account is not in, the message now gives a step you can do: change the group of the T3 home, move the file, or make a new copy of it. It used to tell you to give the file to that group, which macOS refuses. The tests that check these messages also pass on macOS again.
