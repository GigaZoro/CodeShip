## 2026-12-29 — Checks no longer fail on a command that had already stopped

- For developers: on a busy machine, `vp run check:changed` could fail because two command tests took a stopped program for a running one while the system had yet to clear it away. They now tell the two apart.
