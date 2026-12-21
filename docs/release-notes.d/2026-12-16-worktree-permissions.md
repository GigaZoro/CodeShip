## 2026-12-16 — Keep stricter file permissions across worktree release

- On Linux and macOS, `t3 thread release-worktree` can preserve stricter permissions on tracked files. CodeShip checks that it can restore them before removing the checkout and reports unsupported metadata when you request release.
