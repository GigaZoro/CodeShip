## 2027-01-01 — The daily cache comparison also covers tests in random order

- Maintainers: the daily comparison of cached `check:changed` passes also runs again, uncached and in the same order, each cached pass of a changed test in random order. A cached test pass recorded in a way the comparison does not know now leaves it incomplete instead of unseen.
