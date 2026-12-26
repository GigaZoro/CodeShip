## 2026-12-26 — Stop storing duplicate Read-image base64 bytes in SQLite

- File-read tool outputs that already preview from disk via `viewedImagePath` no longer store unserved base64 image payloads in `statev2.sqlite`, MCP App image outputs use one canonical idempotent bounding rule across storage and detail delivery, and work-log inspectors skip redundant `tool-output-image` asset requests for disk-backed items.
- Online incremental vacuum now reclaims up to 4,096 pages per minute (~22.5 GiB/day) in small batches without starving writers, and the server logs monotonic-clock-deduplicated warnings when 7 days of projected database growth would exhaust free volume space or when the free-space check fails.
