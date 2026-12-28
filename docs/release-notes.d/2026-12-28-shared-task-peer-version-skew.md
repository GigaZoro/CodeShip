## 2026-12-28 — Unreadable replies from same-version peers no longer stall shared tasks

- One-machine shared scheduled tasks now mark another machine as running an incompatible version only when its decoded response reports a different claim protocol (or predates `lastRun`), or when its version differs from this machine's without a matching cached claim protocol.
- Unreadable peer task-list responses now retry once immediately within the existing 20-second check timeout, and same-version unreadable replies fall back to plain unchecked peers so deterministic quorum and rank order still run the occurrence without mutual stand-downs or duplicate runs.
- `t3_fleet_pause` status now reports `unverifiedStartupLinks` whenever a reachable linked machine fails to decode during the startup fleet-pause pull before launches are released, clearing each link once a later reconcile verifies it.
