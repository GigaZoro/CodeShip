## 2026-12-12 — Scheduled tasks keep their place when a repository is busy

- When a repository fills up, a waiting scheduled task keeps its place across retries. A recurring task can no longer take the last slot ahead of an older recovery check on the same server. Other repositories continue to run independently.
