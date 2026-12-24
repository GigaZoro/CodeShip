## 2026-12-22 — Blocked tool calls no longer count as failures

- Monitoring counts tool calls that a permission rule or hook blocked separately from failed ones. Failure reports classify them as metrics, also when a workflow member or a forked skill made the call. The update corrects older entries in this machine's failure ledger when CodeShip had stored why the call was blocked. Older calls of workflow members and forked skills stay as they were. Fleet reports keep the entries they already received. A command that ran and exited nonzero still counts as a failure.
