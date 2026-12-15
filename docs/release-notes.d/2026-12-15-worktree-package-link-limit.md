## 2026-12-15 — Worktree backups at the hard-link limit

- CodeShip can preserve package files that have run out of hard links. It keeps an independent copy and checks it again before releasing the checkout.
