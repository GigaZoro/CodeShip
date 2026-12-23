## 2026-12-23 — A finished task reaches a running Auto chat at once

- When a delegated task or a background command finished while its Auto chat was still working, the message was refused and retried for as long as Auto preferred another account, often until the turn ended. It now joins the running turn on that turn's own account (AB#18198).
- A finished task whose message is still refused after a minute is now logged as an error.
