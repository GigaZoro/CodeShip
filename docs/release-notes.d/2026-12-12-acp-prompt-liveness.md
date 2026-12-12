## 2026-12-12 — Reliable prompts and scheduled waits

- Antigravity can wait for a scheduled timer without losing the turn early. If the timer expires and the provider stays silent, recovery still runs.
- Prompts that never reached the provider can be retried. A cancelled or replaced turn can no longer receive a queued ACP message later.
