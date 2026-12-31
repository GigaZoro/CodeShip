## 2026-12-31 — Repair memory hard floor and queued repair reservation

- Automated starts now enforce fixed memory hard floors (under 512 MiB available, macOS memory compressor at or above 50%, or critical memory pressure) regardless of adjustable reserve settings.
- Queued repair delegations (`broken_main` / `incident`) can now claim the single concurrent repair reservation above the memory hard floor, sample live memory fresh before admission, and be surfaced even behind more than 200 ordinary waiters.
