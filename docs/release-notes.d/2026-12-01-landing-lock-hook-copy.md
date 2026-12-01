## 2026-12-01 — A landing conflict in the landing scripts no longer wedges the worktree

- Maintainers: when a landing's rebase conflicts in the landing script or a lock hook, it now stops with the conflict and leaves the branch as it was. Before, every ref update failed on the half-rebased file, `git rebase --abort` included.
- The lock hooks run a copy of the check that the lander saves in the git folder beside its lock, not the checkout's scripts, and the lander's own rebase runs no hooks.
