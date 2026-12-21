## 2026-12-21 — More accurate Claude API credit holds

- CodeShip can price known Claude models before the first price download completes. It checks for new prices when a model is missing and keeps the grant blocked while any cost is unknown.
- A damaged history record affects only grants whose history could include it. A meter error no longer shows the grant cycle end as a recovery date.
- One-time tasks waiting for credit can resume when metering recovers or billing is confirmed, even if the balance label stays the same.
