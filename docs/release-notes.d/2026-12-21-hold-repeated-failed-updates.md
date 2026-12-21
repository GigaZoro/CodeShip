## 2026-12-21 — Hold recurring pre-install update failures before draining chats

- Migrating server updates now verify database backup space and WAL pinning before entering the update drain or stopping the running server.
- Automatic updates hold a target release that fails a pre-install check and record the hold reason on an update receipt instead of draining and retrying all night, resuming once a newer release arrives or disk space, database size, or the running build changes.
