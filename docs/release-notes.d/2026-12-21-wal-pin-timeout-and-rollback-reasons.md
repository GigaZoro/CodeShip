## 2026-12-21 — Clearer database rollback and WAL pin diagnostics during server updates

- Failed server updates that cannot safely undo a pinned SQLite trial now report `db-pin-rollback-failed`, retain the recovery marker and WAL untouched, and refuse to boot an unverified database until restoration succeeds.
- Truncated WAL pin error output keeps multi-byte UTF-8 text intact without splitting emoji or non-BMP characters.
