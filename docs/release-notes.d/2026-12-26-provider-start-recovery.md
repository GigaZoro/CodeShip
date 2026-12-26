## 2026-12-26 — More accurate run history after a retry

- If a provider rejects a prompt before receiving it, CodeShip keeps the start time from any earlier attempt that ran. A rejected first attempt stays unstarted.
- After a server restart, CodeShip can still report interrupted background work when it cannot confirm that the provider received the message.
