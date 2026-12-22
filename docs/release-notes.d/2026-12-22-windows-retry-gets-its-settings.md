## 2026-12-22 — The Windows check runs a file again when its test process never starts

- When Windows does not start the process for one test file, the check now runs that file once more, as intended since 3 December. The setting that turns this on never reached the tests, so a single slow start failed the whole check and held up new work.
- The check now also records which tests used more than a quarter of their time limit, for the same reason: that setting was lost on the way too.
