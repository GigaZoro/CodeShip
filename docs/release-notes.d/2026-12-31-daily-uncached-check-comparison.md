## 2026-12-31 — Cached check results are verified every day

- Maintainers: each machine now compares its cached `check:changed` passes with uncached runs of main once a day (`vp run cache:audit`). A cached pass that an uncached run contradicts is removed, and that check runs uncached until it is fixed.
- Maintainers: cached passes count for 48 hours after the last clean comparison. Without one, `check:changed` runs every check uncached and says so. It also warns after 36 hours without a clean comparison.
- Maintainers: the trees of failed checks stay in the clone for 14 days, so changes to test selection and caching can be tried on real failures.
