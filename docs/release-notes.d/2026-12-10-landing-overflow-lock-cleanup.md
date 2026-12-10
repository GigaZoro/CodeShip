## 2026-12-10 — Cancelled landings no longer leave locked overflow checkouts registered

- A landing cancelled while Git was still creating its temporary overflow checkout left that checkout registered and locked, and `git worktree prune` skips locked entries, so `git worktree list` kept growing. Removing an overflow checkout now also deletes its own Git registration, however far Git got. A checkout someone moved elsewhere stays registered, other worktrees and their locks are untouched, and a cleanup that cannot ask Git keeps the checkout marked so the next landing retries it.
