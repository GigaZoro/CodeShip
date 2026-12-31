## 2026-12-31 — A cancelled server test run no longer blames a file watch

- A server test that runs out of time says which folders it was watching. That hint also appeared for tests that were still running when the run was stopped early, where it was wrong. It now appears only for a test that ran out of time.
- Server tests that watch a folder through Node's promise API also get no report from the system, so such a test fails on every machine and not only on a busy one.
