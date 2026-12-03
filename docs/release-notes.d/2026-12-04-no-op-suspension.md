## 2026-12-04 — Quiet chats stop polling

- A chat whose last two agent-started turns changed nothing (no edit, no command, only status reads) no longer starts another turn from a timer wake. It waits for a finished task, a pull request change or a message.
