## 2026-12-12 — Queued prompts can switch accounts when usage runs out

- With switch-and-resume enabled, CodeShip checks account availability again when a prompt reaches the front of the queue, including after a wait for a repository slot. If every eligible account is full, the prompt stays queued.
