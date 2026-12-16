## 2026-12-16 — Windows stops commands faster and keeps their arguments out of errors

- On Windows, stopping a command now asks its job host directly, instead of starting a second helper process. Each command gets one stop, and a host that does not finish stopping within 30 seconds is ended.
- Every thread that starts processes on Windows now waits its turn, so a short command's output no longer stays open while another command starts beside it. A thread that dies while starting a process no longer blocks later starts.
- When a command fails to start, its error no longer includes its arguments, which can contain tokens.
