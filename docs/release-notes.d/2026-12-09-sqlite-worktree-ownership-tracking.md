## 2026-12-09 — SQLite worktree ownership tracking

- Added SQLite worktree ownership tracking (`workspaces`, `worktree_owners`, `worktree_backups`, and `codeship_worktree_owners_v1`) with `BEGIN IMMEDIATE` lifecycle transitions, per-worktree singleflight serialization, boot-epoch crash reconciliation of stale `releasing` rows, live-owner migration backfill, and one-shot legacy release receipt import support (AB#11448).
