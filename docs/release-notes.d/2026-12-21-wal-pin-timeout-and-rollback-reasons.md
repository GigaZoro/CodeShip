## 2026-12-21 — Clearer database rollback and WAL pin diagnostics during server updates

- Failed server updates that cannot safely undo a pinned SQLite trial now report `db-pin-rollback-failed`, leave the WAL untouched when the main database file changed during the trial, and return to the previous release cleanly.
- Truncated WAL pin error output keeps multi-byte UTF-8 text intact without splitting emoji or non-BMP characters.
