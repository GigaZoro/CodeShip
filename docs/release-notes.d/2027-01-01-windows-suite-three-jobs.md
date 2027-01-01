## 2027-01-01 — The full Windows test run finishes in about half the time

- For people who work on T3.CodeShip: the full Windows suite that runs after each push to `main` no longer waits about an hour for one long job. The smaller packages, the repository's own scripts and the workflow scripts now run in three jobs side by side. A test checks that every package's tests still run in exactly one job.
