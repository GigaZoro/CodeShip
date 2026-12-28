## 2026-12-28 — Migrations run the query plan tests

- Maintainers: `check:changed` now runs the server's query plan tests when a migration changes, because a new index can move an unrelated read to itself.
