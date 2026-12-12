## 2026-12-12 — Keep each retry's original failure

- Failure reports preserve the original cause when a provider updates the same turn during a retry. Replaying a report after recovery keeps the same incident fingerprint.
