## 2026-12-24 — A check that is already running moves up when its turn to land comes

- While a change waits to land, its checks start early. When its turn came, those checks got more processor time but still queued behind other chats' checks for a place to run tests, so everyone behind them waited too. They now go to the front of that queue as soon as the turn arrives. The landing report also shows how long a landing waited for a test place during its turn.
