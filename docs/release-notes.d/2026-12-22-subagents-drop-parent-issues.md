## 2026-12-22 — Subagent chats no longer copy their parent's linked issues

- A subagent chat now starts without the issues linked to the chat that started it, so an issue's
  linked chats list only the chats that linked it, and the sidebar loads fewer issue details.
- Updating removes the copied links from existing subagent chats. Issues a subagent linked itself,
  and links on every other chat, stay.
