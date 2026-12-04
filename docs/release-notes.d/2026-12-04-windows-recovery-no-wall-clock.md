## 2026-12-04 — Windows command recovery ignores clock changes

- After a restart, a Windows command whose pid file has no recorded creation time is no longer judged by wall-clock times, so setting the clock back can no longer mark it lost. Commands recorded with a creation time were already matched by it.
