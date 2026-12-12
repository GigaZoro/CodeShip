## 2026-12-12 — Failure counts during a burst

- Added a regression test that checks every failure is counted once when a daily limit sends later attempts to overflow. It also checks that a new day or a different error code starts with full detail.
