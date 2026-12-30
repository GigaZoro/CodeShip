## 2026-12-30 — Stopping git or another command on Windows no longer holds up other processes

- On Windows, stopping the same command twice, or stopping it and then closing what it ran for, starts one helper process instead of one for each. Each helper has to wait its turn with every other process that starts.
- A command that has ended is cleaned up at once, even while another process hangs as it starts. Before, that could take a minute.
- When the server's thread for commands dies while a helper waits for its turn, other processes start right away. Before, they could all wait a minute.
- Maintainers: the server alone decides when a command's Windows job is emptied, and the command worker only starts the helper it is told to. The wait of that helper for its turn no longer counts against a process deadline around the stop. An agent's stop already worked this way.
