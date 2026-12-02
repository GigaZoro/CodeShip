## 2026-12-01 — Monitoring's "Stopped by hand" counts only your stops

- **Stopped by hand** in Monitoring now counts only runs you stopped with Stop or Force stop, and
  only their time as lost. Before, it also counted runs a scheduled task skipped, runs an agent
  stopped and child chats stopped along with their parent. Their failures were then counted twice.
- An agent that stops a chat without giving a reason is now shown as **Stopped by an agent**, and a
  chat stopped along with its parent as **Stopped with its parent**. Before, both read **Stopped by
  user**.
- Stored analyses are made again with the new count.
