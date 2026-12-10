## 2026-12-10 — Cancelled landings no longer leave locked overflow checkouts registered

- A landing cancelled while Git was still creating its temporary overflow checkout left that checkout registered and locked, so `git worktree list` kept growing with entries Git would not prune. Cleanup now unlocks and removes the registration of exactly the checkout it owns; every other worktree, and any lock a person set, is left alone. The sweep of old temporary landing checkouts also skips any locked worktree instead of removing it.
