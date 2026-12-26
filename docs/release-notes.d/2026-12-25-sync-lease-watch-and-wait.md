## 2026-12-25 — Landings watch upstream sync leases and wait outside the queue

- Maintainers: `landing-turn.cjs land` now watches `refs/heads/landing-lease/sync` across local checkout slot waits, pre-wait checks, Windows checks, speculative checks, queue waits, and under-turn checks, stopping overlapping work promptly and releasing any slot, queue entry, or turn.
- Maintainers: instead of failing immediately with `sync-lease` while an upstream sync holds overlapping paths, `land` now waits outside `main`'s queue, warm checkouts, and worktree lock for up to four hours awake (`phases.syncLeaseWait`, carried across `rebased` relaunches), then rebases onto fresh `main` if needed and resumes automatically. No change to the app.
