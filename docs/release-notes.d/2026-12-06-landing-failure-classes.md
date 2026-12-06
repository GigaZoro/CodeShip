## 2026-12-06 — Landing metrics classify failed attempts

- `node scripts/landing-metrics.ts` now shows, per day, why attempts did not land (code, repeat, infra, Windows, conflict) and whether it was before or after the wait, plus the failure rate of the check under the turn.
