## 2026-12-20 — check:changed passes the React Compiler filter before the test files

- `vp run check:changed` now passes the React Compiler coverage step's test-name filter before the coverage test files instead of last. On a Mac whose endpoint security agent kills a process when its working directory and last argument pass 1 KiB, a change to about a dozen or more client source files used to fail that step at once with exit 137 and no output, which also stopped `land`.
