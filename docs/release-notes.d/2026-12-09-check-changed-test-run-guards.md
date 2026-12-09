## 2026-12-09 — Maintenance: `check-changed.test.ts` cases no longer time out under load

- Maintainers: the fixture cases in `scripts/check-changed.test.ts` that make two to four whole `check:changed` runs shared one 60-second limit, so on a loaded machine they ran at up to 99% of it and failed landings that changed only a `scripts/` file. Each run is now killed and reported after 60 seconds of its own (180 on Windows), the case's limit covers its runs, the file's unit cases keep the usual limit, and a case that makes more runs than its limit covers fails at once and names the fix.
