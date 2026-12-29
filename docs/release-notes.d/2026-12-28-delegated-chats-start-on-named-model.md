## 2026-12-28 — Delegated chats start on the model you named

- A chat on Auto can again delegate to a named model while the repository is full. The delegated chat waited for a slot, and when the slot came it was put on hold instead of starting.
- Delegated chats that were on hold for this reason start by themselves after the update. One you stopped, or one that waits with a message you typed, stays on hold until you resume it, and then starts on the named model.
- A fork of a chat on Auto stays on Auto and gets its own account check. It no longer carries over the original chat's wait for a usage limit.
