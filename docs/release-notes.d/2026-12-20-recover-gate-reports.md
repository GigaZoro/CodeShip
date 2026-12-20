## 2026-12-20 — Keep failed checks visible across restarts

- CodeShip now records a failed landing even when the reporting tool is missing or the command stops early. It recovers the report without repeating the push.
- Required checks keep their classification after a folder change or a shell wrapper. The audit uses the original command record, so a software update cannot change which check it expects to find.
