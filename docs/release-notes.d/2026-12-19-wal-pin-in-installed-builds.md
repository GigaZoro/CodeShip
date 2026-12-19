## 2026-12-19 — Background service updates no longer copy the whole database

- Installed builds now pin the database for a background service update instead of copying it. Before, the pin never started in the installed `t3` executable, so every migrating update copied the whole database without checking free space, and on a large database it failed with `db-backup-failed`. If the database cannot be pinned, for example because another process keeps it busy, the update fails with a `db-pin-*` reason that names the cause, and the server restarts on its current version.
