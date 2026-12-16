## 2026-12-16 — Check disk space before creating a worktree

- CodeShip checks the repository and worktree drives before creating a branch. If either has less than 1 GiB free, it reports how much space remains. If the drive fills during checkout, CodeShip explains the Git error without exposing file names.
