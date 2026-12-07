## 2026-12-07 — Orchestrator capabilities answer again after a manual start

- `orchestrator_capabilities` no longer fails with an internal server error once an implementation start without a scheduled purpose has been recorded; its recent admission decisions now hold the same JSON the admission journal file does.
