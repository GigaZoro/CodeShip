## 2026-12-20 — Truthful queued and delegated wait state

- Idle chats with a queued follow-up message (for example during an update drain) no longer show a fake Working/Thinking indicator or a no-op Send now button; each queued message now explains why it is waiting.
- Finished delegated subagents and commands whose results have not yet been delivered back to their parent chat now stay visible as "Waiting to continue" in the chat, sidebar, and mobile views (without a destructive Stop button) until the parent resumes.
