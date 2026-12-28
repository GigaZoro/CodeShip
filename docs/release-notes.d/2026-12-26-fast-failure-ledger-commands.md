## 2026-12-26 — Faster failure ledger commands

- `t3 failure-receipts` and `t3 report-failure` now start without loading the rest of the command line, so incident monitoring no longer times out waiting for them on a busy computer.
- Reading the failure ledger no longer creates folders, changes permissions or removes old uploads in the T3.CodeShip home.
