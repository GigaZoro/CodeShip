## 2026-12-09 — Prevent thread deadlocks after retiring stalled Antigravity runtimes

- Antigravity turns whose process is retired after answering no longer stay open waiting on background `schedule` tools from the stopped process, so the turn completes cleanly and the next turn starts a fresh runtime.
- Mid-turn prompt steering in ACP now fails cleanly with a new-turn retry instead of hanging forever if the underlying prompt fails or interrupts before dispatch, and `ProviderTurnControlService.steer` enforces an awake timeout so a hung provider steer can no longer wedge a thread's effect queue in `starting`.
