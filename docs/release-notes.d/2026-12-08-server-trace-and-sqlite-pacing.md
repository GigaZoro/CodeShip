## 2026-12-08 — Bound server traces, pace SQLite checkpoints, and speed up database compaction

- Lowered the default server trace ring from 128 to 8 rotated files (512 MiB total) and removed per-item trace spans in storage cleanup and agent session scanning that flooded the trace log.
- Paced background SQLite WAL checkpoints with a 30-second minimum interval, a 16,000-frame bypass cap, and a 32,000-frame writer autocheckpoint backstop to prevent full-sync storms during compaction while keeping `checkpoint_fullfsync` durability enabled.
- Moved online database fragmentation scans to a traced background reader, skipped online `dbstat` scans above 512 MiB so large databases no longer pin the WAL during compaction, ran global event-store pruning ahead of per-thread passes, and skipped permanently kept `thread.created` rows during event-prune paging (AB#8139).
