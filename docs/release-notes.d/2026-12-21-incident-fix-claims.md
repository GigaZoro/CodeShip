## 2026-12-21 — One fix chat per incident

- Monitoring and agents reuse the same fix chat for an incident. Recording an occurrence alone never starts a chat. If delivery is uncertain after a restart, CodeShip keeps the original chat and avoids resending the prompt.
- A fix chat that is still working, or waiting for its own checks or landing to finish, is never replaced.
- After two failed fixes on the same default branch commit, CodeShip pauses new attempts. When the incident identifies an operating system, the fix must run on a matching machine.
