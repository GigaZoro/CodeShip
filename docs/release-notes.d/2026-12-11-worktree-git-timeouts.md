## 2026-12-11 — Git timeouts during workspace recovery

- Workspace recovery retries Git reads once after a timeout. If Git still times out, opening or attaching to a terminal reports the Git timeout.
