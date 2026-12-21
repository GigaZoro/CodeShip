## 2026-12-18 — Every MCP tool is checked for what agents see of it

- The checks that keep each MCP tool's parameter descriptions visible to agents, and its unknown arguments refused, now also cover `read_material`, the one tool a restricted reviewer gets. A new toolkit can no longer be added without these checks: a test fails until it is listed with the others. Nothing changes in what agents see today.
