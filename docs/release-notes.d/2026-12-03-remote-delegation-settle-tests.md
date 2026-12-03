## 2026-12-03 — Landing checks no longer fail on two test setup gaps

- The remote delegation tests give the linked box what the settle gate reads, so its delegated threads settle instead of retrying until the test times out.
- The command-line argument tests wait as long as the test itself may run before they stop a slow script, so a loaded Windows runner no longer fails a script that refuses correctly.
