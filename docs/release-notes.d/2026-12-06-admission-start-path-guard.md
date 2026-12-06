## 2026-12-06 — Every implementation start leaves an admission record

- Exempt and repository-less starts now write an admission journal record like every other start, so the journal covers each start.
- `orchestrator_capabilities` lists the newest admission decisions under `capacity.recentAdmissionDecisions`, answering "why is this waiting?".
- A server test fails when a new file starts threads without going through the admission service or being classified.
