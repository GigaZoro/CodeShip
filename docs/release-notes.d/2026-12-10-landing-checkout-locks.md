## 2026-12-10 — Landing checkouts respect Git worktree locks

- Landing cleanup preserves unrelated worktree registrations and locked legacy checkouts. Landings can use another warm slot when the preferred checkout is locked.
- Warm checkouts can recover after file checkout is interrupted. A pre-turn check reports the paths and reasons when all warm slots are Git-locked. Existing locks marked `initializing` are preserved because users can set the same reason.
