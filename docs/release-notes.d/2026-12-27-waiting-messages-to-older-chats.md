## 2026-12-27 — A message that waits for an offline machine reaches older and subagent chats

- On web and desktop, a message you wrote to an older settled chat or a subagent chat while its
  machine was offline is now sent after the machine reconnects, even when another chat is open.
  Before, it was marked as failed because the chat supposedly no longer existed.
- Only a message to a chat that was really deleted is still marked that way.
