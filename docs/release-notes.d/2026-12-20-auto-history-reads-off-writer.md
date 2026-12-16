## 2026-12-20 — Auto's usage history no longer stalls the server

- Before choosing an account, Auto reads up to 35 days of usage history. Those reads used the database's single writer and held it for up to a minute at a time, about once a minute, so other work waited behind them. A resumed chat's tool list could time out after 30 seconds. They now run on a background reader, so they never block writes or quick lookups.
