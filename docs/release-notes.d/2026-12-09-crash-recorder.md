## 2026-12-09 — Settings → Diagnostics answers "Why did it die?"

- The server now records what happened around a crash, a freeze, a process stopped for running out of memory, and many clients disconnecting at once, with how much memory was in use and what kind it was. Diagnostics lists the newest of these for the selected environment. Records stay on the server's machine for up to 7 days and at most 200 MB.
- Memory details and the checks on individual agent processes need a Linux server.
