## 2026-12-19 — A provider session that is still closing when the computer sleeps is no longer given up on at wake

- When a provider session stops, T3.CodeShip waits up to 30 seconds for it to close before moving on. That wait now counts only time the computer was awake. A session still closing when a Mac or Windows PC went to sleep is no longer treated as stuck the moment it wakes.
- Server shutdown waits for sessions that are still closing in the same way, including a session whose stop was cancelled while it was closing.
- A close that really takes 30 awake seconds is still logged and left to finish on its own, as before.
