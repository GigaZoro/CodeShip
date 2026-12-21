## 2026-12-20 — The server log says how a provider session's close ended after its stop was cancelled

- When a provider session's stop was cancelled while the session was still closing, the close went on but the server log never said whether it finished or failed. It now records either outcome, the same way it does for a close that outlasts its 30-second wait, so a provider process that failed to stop shows up in the log.
