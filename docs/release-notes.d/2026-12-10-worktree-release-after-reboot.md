## 2026-12-10 — Worktree cleanup survives a reboot

- CodeShip can release an unchanged worktree after a reboot changes its volume’s device number. This also covers worktrees set up or queued for release before the update. Changes to installed files still keep the worktree in place.
