## 2026-12-05 — Enforced machine budgets keep review and rework moving

- Under implementation admission enforcement, urgent and person-requested starts hold their machine seats while starting, so another start cannot take them.
- A full landing buffer is passed only by messages from review threads or drain schedules, not by any message to a chat with an open pull request, and rework still needs a free machine seat.
- A waiting message that the buffer or seat limit refuses no longer holds back review feedback or messages that need no new seat behind it.
