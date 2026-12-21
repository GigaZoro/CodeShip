## 2026-12-16 — Balance server tests by platform

- Server test shards and cached test groups now use the same platform timings. Refreshing timings leaves cached results reusable.
- Windows checks flag individual tests that exceed a quarter of their timeout, including tests in new files.
