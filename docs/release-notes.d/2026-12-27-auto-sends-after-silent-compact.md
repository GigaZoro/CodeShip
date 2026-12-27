## 2026-12-27 — Auto chats accept messages again after a silent compaction

- When Auto compacted an idle chat on another account, every later message in that chat was refused with "Auto needs a verified route for this account and model". Messages and scheduled continuations now stay on the account the compaction moved to.
- A message to an Auto chat keeps the mode its agent switched to, such as leaving plan mode, instead of going back to the mode the chat started in.
