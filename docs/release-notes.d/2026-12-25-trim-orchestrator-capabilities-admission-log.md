## 2026-12-25 — Agents get a much shorter `orchestrator_capabilities` answer

- `orchestrator_capabilities` no longer sends the log of recent admission decisions or the parked slots of silent machines unless an agent asks for them. Across 400 answers recorded on one machine, this leaves 48% of the bytes. Calls with `usage: true` keep 54%, because the usage meters stay.
- To see why a start waited, call it with `view: "full"`: it adds `capacity.recentAdmissionDecisions` and `capacity.parkedImplementationSlots`. `view: "routing"` leaves `capacity` out. An older linked machine refuses `view`, so leave it out for that machine.
- Each answer now carries `generatedAt`, the UTC time it was built. Accounts turned off in Settings stay in `providers`, marked `enabled: false` and without their models.
