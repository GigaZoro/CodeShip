## 2026-12-04 — Approval answers record which client gave them

- Maintainers: each answered approval or question now records whether the phone, desktop or web client answered it, and whether no desktop or web client was in use. `node scripts/approval-metrics.ts <statev2.sqlite copy>` summarizes answers, waiting minutes and unanswered requests per client.
