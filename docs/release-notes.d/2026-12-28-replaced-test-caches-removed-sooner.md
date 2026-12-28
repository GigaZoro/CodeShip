## 2026-12-28 — Maintainers: replaced test caches no longer fill the disk

- `check:changed` starts a new shared test cache each time the current one reaches 1 GiB, and kept every replaced one for three days. On a busy server that held about 45 GB that no new run could use. A replaced cache is now removed 13 hours after its last run started, when no run can still be using it.
