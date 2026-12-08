## 2026-12-08 — Delegated Auto workers start at the standard tier and escalate on failed checks

- Delegated Auto workers now start on a standard-tier model and effort instead of defaulting every task to frontier, while money, security, concurrency, migration, and architecture tasks keep a deep risk floor.
- Coordinators can escalate one tier (`routing.escalateFrom`) after repeated check failures, a loop-guard abort, or a review blocker, and escalations, risk floors, loop-guard aborts, and repeated check failures are recorded in `auto_decision_events`.
