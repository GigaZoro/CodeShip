## 2026-12-08 — One-way machine isolation: signed-out T3 Connect status and shared scheduled task opt-out

- **Settings → Machines & access → T3 Connect** now shows active tunnel status and reachability, and lets you turn T3 Connect off or adjust host-side preferences, even when the desktop app is signed out of T3 Connect (supporting one-way access where other devices reach a host that sees no other machines).
- Added a per-machine **Follow shared scheduled tasks** setting (`followSharedScheduledTasks`, default on) in **Settings → Machines & access** (and mobile **Settings → Maintenance & about**). Turning it off keeps a machine isolated from shared scheduled tasks without having to exclude it on every task.
