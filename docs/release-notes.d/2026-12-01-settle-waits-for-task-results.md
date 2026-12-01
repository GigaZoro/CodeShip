## 2026-12-01 — Chats no longer settle while a finished command or delegate is reporting back

- A chat waiting on a background command or delegated task no longer auto-settles in the moment that work finishes, before the agent has read its result. Such chats used to drop out of the active list and reappear a second later.
