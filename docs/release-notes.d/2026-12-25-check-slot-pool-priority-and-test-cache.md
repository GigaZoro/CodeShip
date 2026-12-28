## 2026-12-25 — Shared host check-slot pool, priority sync checks, and resilient test-cache publishing

- Maintainers: `vp run check:changed` now sizes its shared slot-file pool from one host-level ceiling (`check_slots.max_workers` or total host memory and cores) instead of each process's cgroup `availableMemory()`, while keeping per-run concurrency as that run's own worker cap and removing a duplicate stale-temp-dir sweep.
- Maintainers: leased `upstream-sync check` runs now set `CHECK_CHANGED_SLOT_PRIORITY=1`, prioritizing their slot waits ahead of ordinary checks without preempting under-turn landings, blocking free slots while running, or enabling landing fail-fast.
- Maintainers: a mid-run input difference during `check:changed`'s periodic 15-second test-cache publish (such as a test's short-lived scratch executable) now holds back only that publish and resumes on later clean checks; only the post-test comparison decides whether to discard the test step.
