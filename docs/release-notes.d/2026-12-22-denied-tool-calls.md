## 2026-12-22 — Blocked tool calls no longer count as failures

- Monitoring counts tool calls that a permission rule or hook blocked separately from failed ones. Failure reports classify them as metrics, including older receipts with matching evidence. A command that ran and exited nonzero still counts as a failure.
