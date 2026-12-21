## 2026-12-27 — Auto keeps the reset time for background work

- If a verified account runs out of quota just before a scheduled task or a delegated result starts, CodeShip records the affected model or account and its known reset time. Automatic recovery can then wait for that reset or use another eligible account when switching is enabled.
- When the provider gave no reset time, CodeShip no longer shows its own estimate as the reset, and background turns that stop on the limit no longer make it last longer.
- An account whose sign-in could not be renewed for a moment is tried again instead of being reported as out of usage.
