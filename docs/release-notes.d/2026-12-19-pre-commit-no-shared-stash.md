## 2026-12-19 — Commits in two worktrees at once no longer fail on the shared stash

- The repository's pre-commit hook no longer keeps lint-staged's backup in the stash, which every worktree of a clone shares. Two worktrees committing at the same time could fail one commit ("Failed to clean up temporary files!") or drop the other's backup and leave stray `lint-staged automatic backup` entries behind. Partly staged files still keep their unstaged part; a formatter or lint task that fails now leaves its edits in the working tree instead of reverting them.
