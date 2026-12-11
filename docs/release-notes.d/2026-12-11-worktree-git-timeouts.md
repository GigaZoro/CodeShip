## 2026-12-11 — Git timeouts during workspace recovery

- Workspace recovery retries Git reads once after a timeout. If Git still times out while recovering a missing folder, the terminal reports the timeout and asks you to retry. An existing folder still opens so you can inspect it.
