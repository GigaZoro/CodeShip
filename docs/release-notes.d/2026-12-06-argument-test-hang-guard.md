## 2026-12-06 — Command-line argument tests no longer fail on a slow Windows runner

- The refusal tests for the repository's command-line scripts now wait just inside the test's own time limit before treating a script as hung. A loaded Windows runner took 45–48 seconds to start some scripts, so the old 45-second guard failed scripts that would have refused correctly.
