## 2026-12-06 — Scheduled tasks open in a side sheet

- Opening, creating, duplicating or moving a scheduled task now happens in a side sheet next to the table, with its own link, so Back closes it and the link reopens it. Webhook deliveries open in the same sheet.
- Saving, deleting or moving a task that someone changed since you opened it no longer overwrites their change: CodeShip keeps the newer version and offers **Load latest version**. This applies on web, desktop, mobile and to agents that edit schedules.
- A move copies the task to the new machine before removing it from the old one, and takes the copy back if the original changed meanwhile.
