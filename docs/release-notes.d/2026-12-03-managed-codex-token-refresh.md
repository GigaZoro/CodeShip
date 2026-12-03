## 2026-12-03 — Codex sessions on a shared ChatGPT sign-in keep working past their first token

- A Codex session signed in through the shared ChatGPT account now fetches its renewed token while it runs. Before, once the first token expired, every turn in that session failed at start with "400 Bad Request" until Codex was restarted, and Auto and delegated tasks kept sending work to it.
