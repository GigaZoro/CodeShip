## 2026-12-11 — Queued messages resume after provider failures

- Chat messages, pull request updates, and delegated completions keep their queue order. After a lost connection or provider overload, automatic recovery retries the failed turn before starting queued work.
