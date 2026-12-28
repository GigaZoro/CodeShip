## 2026-12-28 — Faster failure capture audits

- `t3 report-failure --audit` now samples failures across the full seven-day window, even when thousands of large tool results arrive after a failure.
