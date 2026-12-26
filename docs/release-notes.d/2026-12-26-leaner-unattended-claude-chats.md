## 2026-12-26 — Claude subagents and scheduled chats start with fewer tokens

- Claude chats nobody types in (subagents, delegated tasks, scheduled chats, chats an agent launched and workflow steps) now start without the Claude Code tools made for a person at the chat: artifact pages, question cards, self-paced wake-ups and Claude Code's own workflows. In a measured start the first request went from about 48,600 to 37,700 tokens, and every later request in the chat is smaller by the same amount.
- Chats with Ultracode on keep Claude Code's workflows. Chats you start yourself and your forks keep every tool.
