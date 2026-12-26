## 2026-12-26 — Backfill stored Read-image bloat online and in `t3 doctor`

- Existing CodeShip databases now strip unserved Read-image base64 bytes from `orchestration_v2_projection_turn_items` and `orchestration_events` (including active chats) during background maintenance (`compacted-at-v3`) and offline `t3 doctor --fix`, with durable resumable cursors and in-place incremental vacuum when full `VACUUM` is not required.
- `t3 doctor` reports `unstripped tool images` bytes and recommends database space reclamation when unstripped payloads are detected.
- Hardened cold-thread retention and image backfilling with exact payload/tombstone conflict guards, short reader-snapshot byte budgets across pauses and conflict rereads, `json_valid` protection for deeply nested (>1,000-level) JSON, and key-exact SQL candidate matching.
