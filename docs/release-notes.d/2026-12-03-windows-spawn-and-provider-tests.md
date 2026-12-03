## 2026-12-03 — Windows process and provider test fixes

- Process launcher tests no longer fail on Windows when a stopped process resets its connection, or when Windows ends a helper process together with the process that started it.
- A provider registry test no longer misses a status update that arrives before it starts listening, which made it time out on slower machines.
