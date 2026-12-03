## 2026-12-03 — Windows process and provider test fixes

- Process launcher tests no longer fail on Windows when a stopped process resets its connection, or when Windows ends a helper process together with the process that started it.
- Provider registry tests no longer miss a status update that arrives before they start listening, which made them time out on slower machines.
