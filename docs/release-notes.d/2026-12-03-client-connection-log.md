## 2026-12-03 — The server logs why each client connection ended

- The server now writes `client-connections.ndjson` beside its trace file. Each client disconnect is recorded with its close code, socket error or expired or revoked session and how long it was connected, as is every request that took more than 3 seconds, timed until its reply was sent.
- Together with `event-loop-stalls.ndjson`, this tells a client crash or dropped network apart from a server stall.
