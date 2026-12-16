## 2026-12-17 — Reviews can confirm a commit passed its checks

- `node .github/scripts/check-changed-receipt.cjs covers <sha>` tells a review whether `vp run check:changed` passed for that commit against its own base. It exits 0 when it did, 1 when it did not (and names the command to run), and 2 when it cannot tell or the commit is already on main.
- The ship skill and the contributor guides now say to run `vp run check:changed` on the committed head before any review round, so reviews start on commits that can land.
