## 2026-12-28 — Upstream merges can be measured before they start

- Contributors can run `node scripts/upstream-sync-census.ts` to see how many files the next merge from T3 Code would conflict in after 50 to 500 upstream commits, and how many commits fit within 25 conflicting files. It changes nothing in the checkout.
