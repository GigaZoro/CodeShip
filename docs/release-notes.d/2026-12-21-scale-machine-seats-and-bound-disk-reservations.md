## 2026-12-21 — Scale machine implementation seats and bound workspace disk reservations

- Default implementation admission now runs in `enforce` mode (gating ordinary writers on machine seats and `main` health instead of the legacy fleet-wide repository cap; set `T3CODE_IMPLEMENTATION_ADMISSION=shadow` to roll back).
- Default per-machine implementation seat limits now derive from 1 seat per CPU core and 1 seat per 2 GiB of total RAM after a 6 GiB reserve, letting higher-core servers and laptops run more concurrent work while live memory admission continues gating RAM pressure.
- Workspace disk install samples are now capped at 4 GiB and hung setup terminals release their workspace disk reservation after 15 minutes so unrelated volume writes or stuck setup shells cannot deadlock new worktrees with `disk_full`.
