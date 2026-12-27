## 2026-12-27 — Upstream sync skips package suites already covered by step 7a

- `node scripts/upstream-sync.ts check` records every test file that passed or was host-skipped during step 7a, and `node scripts/upstream-sync.ts suites <package dir>...` skips any package already covered at the same commit and base instead of re-running its full suite.
- Packages with uncovered tests run through `vp run check:changed --suites` on the shared slot budget with a 120-minute default timeout for `apps/server` while renewing the sync lease.
