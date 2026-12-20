## 2026-12-11 — Recheck funding when Auto switches accounts

- Auto checks that the chosen account, model and workspace still have included capacity when a turn starts, including after a retry or handoff. If funding cannot be verified, the turn waits or reports why it could not start.
- Automatic retries and background writing skip Gemini API-key and Agent Platform accounts. Paid Claude extra usage no longer counts as available plan capacity.
- Auto keeps the task’s model requirements when you edit or resume a queued message, switch accounts or change workspaces. If CodeShip cannot verify a switch, it leaves the current turn and queued message in place.
