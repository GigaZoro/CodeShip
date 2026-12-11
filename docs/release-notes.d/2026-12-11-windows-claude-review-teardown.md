## 2026-12-11 — Windows review test cleanup

- The Windows assignment-isolated Claude review test closes its fixture before removing the temporary workspace and retries briefly if Windows still reports the directory as busy.
