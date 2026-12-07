## 2026-12-07 — Threads stopped by an overloaded provider resume on their own

- When Claude answers "API Error: 529 Overloaded" and the turn stops, the thread now resumes by itself, as it already did after a lost internet connection. The first try comes after two to three minutes, and the waits grow while the provider stays overloaded, for roughly four to seven hours in all. Codex and Kimi threads resume the same way when they report an overload.
- A thread you stopped, snoozed, settled or archived is left alone. **Resume** continues an overloaded thread right away, and **Retry threads after network errors** in Settings → Threads → Recovery turns the automatic resume off.
- After a lost connection, a resumed turn that only kept retrying the connection no longer counts as progress, so it can no longer restart at once over and over for up to a day.
