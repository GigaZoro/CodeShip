## 2026-12-25 — Faster failure-capture audits on large databases

- `t3 report-failure --audit` now runs through targeted partial and covering SQLite indexes and evaluates each failed delegate's turn-item lookup at most once via materialized CTEs instead of scanning large history tables or reparsing `payload_json` blobs, preventing 15-second audit timeouts on multi-gigabyte databases and speeding up live subagent failure triggers.
