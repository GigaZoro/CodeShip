## 2026-12-28 — Upstream merges can be measured before they start

- Contributors can run `node scripts/upstream-sync-census.ts` to see what the next merge from T3 Code faces: how many files conflict at each size, the newest upstream commit at least 6 hours old whose checks passed and that nobody reverted, and which files both sides change most. It changes nothing in the checkout.
