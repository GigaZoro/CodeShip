## 2026-12-19 — Commits in two worktrees at once no longer fail on the shared stash

- Contributors can commit in two worktrees at once without the pre-commit hook locking the shared stash or dropping another worktree's backup. The warning about skipping the backup is expected. If a formatter or lint task fails, its edits stay in place for inspection.
- Unstaged edits stay out of the commit when a formatter triggers a three-way restore or another process edits an unrelated file. The hook handles filenames such as `file[1].txt` literally and explains when a filename cannot be read as UTF-8.
- The hook stops if a Git step fails, a task is interrupted, or restoring a tracked file would delete a folder in its way. If the hook cannot put unstaged edits back, it prints the recovery patch path and command. Check which edits are missing before applying the patch.
