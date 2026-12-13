## 2026-12-13 — Remote landing worktree cleanup and failure guidance

- Maintainers: remote landings now exclude temporary `t3-remote-land-*/worktree` checkouts from local worktree overlap reports, remove only their own Git registrations without running global `git worktree prune`, automatically sweep dead or pre-AB#8993 remote-land worktrees, orphaned `remote-land-*` branches/refs and expired run folders (preserving live and user-locked worktrees), and print a clear `--local` recovery hint on `remote-failed`.
