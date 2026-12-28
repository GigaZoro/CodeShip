## 2026-12-25 — Tools keep working in chats older than an update

- In a chat started before an update, a tool whose answer changed with that update could be reported as failed although it had done its work. Starting a long command was one of them: the agent saw an error while the command was running. Agents now always get the answer.
