## 2026-12-27 — Auto chats accept messages again after a silent compaction

- When Auto compacted an idle chat on another account, every later message in that chat was refused with "Auto needs a verified route for this account and model". Messages and scheduled continuations now stay on the account the compaction moved to.
- A message to an Auto chat keeps the mode its agent switched to, instead of going back to the mode the chat started in.
- Picking Auto again in a chat that already uses it, or while editing a queued message, no longer leaves messages waiting for **Resume**.
- An independent review now avoids the provider that did the work, even when a queued message is set for another provider.
- After Auto continues a chat on another account by itself, a message sent from a phone no longer takes that chat off Auto.
