## 2026-12-11 — Safer automatic recovery

- CodeShip limits automatic recovery to one retry per request. When switching providers, it starts a fresh session with a short summary and leaves the raw transcript behind.
- When allowance runs low, unattended retries wait. Chats you started remain eligible.
