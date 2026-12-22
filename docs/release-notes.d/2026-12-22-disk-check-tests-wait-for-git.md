## 2026-12-22 — A slow Windows runner no longer fails the disk space tests

- Before CodeShip creates or restores a checkout, it asks Git where the repository's shared data lives, so that it measures the right drive. It waits one second for the answer. A slow test machine could miss that second, so a test measured the wrong drive, reported a full disk and held up an unrelated change. Tests that run real Git now wait for the answer. The app still waits one second.
