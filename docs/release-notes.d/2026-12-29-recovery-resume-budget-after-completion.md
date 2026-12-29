## 2026-12-29 — Long-running chats keep automatic account failover after completed runs

- Automatic usage-limit failover no longer locks out a long-running chat after one earlier recovery succeeded. The automatic resume limit now resets once a run in the same demand completes, while still stopping consecutive unrecovered retry loops.
