## 2026-12-01 — The upstream sync goes first on the files it resolves

- Maintainers: while the weekly upstream sync resolves conflicts, other changes to those files, and to the files that import them, wait to land. `land` and the pre-push check name the time the hold ends; every other change lands as usual. A sync that stops renewing its hold frees main within 90 minutes.
