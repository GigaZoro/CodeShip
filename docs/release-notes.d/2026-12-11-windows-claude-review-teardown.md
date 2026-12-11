## 2026-12-11 — Windows review test cleanup

- Every scoped checkpoint replay test workspace retries briefly when Windows reports its directory busy during cleanup and tolerates a directory that is already gone.
- The assignment-isolated Claude review tests release their services before removing the temporary workspace.
