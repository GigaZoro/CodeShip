## 2026-12-15 — Codex chats no longer stall for two minutes when Codex restarts

- When T3.CodeShip restarts the shared Codex app server while a chat or delegate is starting, the start now fails at once and is retried on the new server, instead of hanging for two minutes and failing.
