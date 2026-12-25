## 2026-12-25 — Trim `orchestrator_capabilities` default answers by removing the admission decision log

- `orchestrator_capabilities` no longer includes the 50-entry `capacity.recentAdmissionDecisions` log in default answers, cutting typical responses by more than half.
- Added an optional `view` parameter (`"fleet_capacity"` default, `"routing"` to omit `capacity`, and `"full"` to include `capacity.recentAdmissionDecisions`), stamped `generatedAt` (UTC ISO-8601) on each response, and kept disabled provider instances inside `providers[]` as compact model-less stubs (`enabled: false`, `models: []`).
