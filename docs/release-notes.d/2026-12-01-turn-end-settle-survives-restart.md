## 2026-12-01 — An agent's turn-end settle or archive survives a server restart

- When an agent settles or archives its own chat during its turn, the request is now saved with the chat. If T3.CodeShip restarts or updates before the turn ends, the chat still settles or archives once the turn completes. Before, the request was lost and the chat stayed active. As before, a failed turn leaves the chat as it was, and so does pinning, snoozing or unsettling the chat, or sending it a new message, before the turn ends.
- Maintainers: the Windows landing check installs Chromium before the render budget, so a change to shared or contract code no longer fails it with a missing Playwright browser.
