## 2026-12-06 — Auto starts workers at the standard tier and escalates on failed checks

- Delegated Auto workers start at the standard tier (Sonnet or Sol at medium effort). Tasks that mention security, payments, migrations, concurrency or architecture start at deep or higher.
- A delegation can set `routing.escalateFrom` to retry one tier higher after failed objective checks. Escalations, risk floors, loop-guard aborts and checks that failed twice are recorded for later review.
