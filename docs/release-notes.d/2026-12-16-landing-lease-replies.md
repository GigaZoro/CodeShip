## 2026-12-16 — More reliable landing recovery tests

- Landing tests now simulate a lost reply only when Git accepts the lease update. Rejected pushes keep their error messages, and other clones stay connected.
