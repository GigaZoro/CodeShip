## 2026-12-15 — Cleanup recognizes delivered delegate results

- CodeShip can release a finished checkout when the parent received the full result in a notification. This covers notifications that name the child thread, older ones that carried several results without it, and results added while the notification still waited to start. A notification that only points to the result still needs a separate record that the parent read it.
- Closing a verified unused side chat no longer blocks release of its shared checkout after cleanup finishes. Chats that had work or lack this evidence still keep the checkout.
- The Windows suite now checks that related chats can release and reopen a shared checkout without losing local work.
