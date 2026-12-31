## 2026-12-31 — Cached check results are verified every day

- Maintainers: each machine now compares its cached `check:changed` passes with uncached runs of main once a day (`vp run cache:audit`). When an uncached run contradicts a cached pass, that machine counts none of the passes that reused cached ones, not for a push, a review, a landing or an upstream sync either, and the check runs uncached until it is fixed. `node scripts/cache-audit.ts status` lists the finding until its work item is filed. A run under way at that moment fails and asks to be repeated.
- Maintainers: cached passes count for 48 hours after the last clean comparison. Without one, `check:changed` runs every check uncached and says so. It also warns after 36 hours without a clean comparison.
- Maintainers: `check:changed` keeps its type check, knip and license passes in a cache of its own, so it no longer reuses those of a plain `vp run typecheck`.
- Maintainers: the trees of failed checks stay in the clone for 14 days, so changes to test selection and caching can be tried on real failures.
