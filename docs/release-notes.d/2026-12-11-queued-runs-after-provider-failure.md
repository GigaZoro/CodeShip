## 2026-12-11 — Queued messages resume after provider failures

- A new chat message or pull request update starts the oldest ready queued turn first. If a temporary provider failure paused the queue and the chat stays idle, CodeShip tries the queue again after 30 seconds.
