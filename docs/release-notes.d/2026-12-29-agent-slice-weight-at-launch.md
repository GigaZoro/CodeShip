## 2026-12-29 — Agents get their CPU share back without a server restart

- On Linux, CodeShip now checks the CPU weight that all agents share each time it starts an agent, not only when the server starts. If two servers started at the same moment and the lower value won, or the server could not read the value then, the main server puts it right the next time it starts an agent. A higher or `idle` weight you set yourself stays.
