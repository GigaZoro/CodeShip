## 2026-12-20 — Background service units now use the stable launcher path

- Installing or updating the background service now configures systemd, launchd, and Windows Task Scheduler to run `<T3 home>/runtime/current/t3` (`t3.exe` on Windows) instead of a versioned `runtime/versions/<version>/` path, using atomic publication on both POSIX and Windows so in-app updates never leave the service unit on an old, missing, or pruned version.
- Existing background services whose unit still names this home's versioned runtime path are migrated to the stable path automatically on startup or immediately after an in-app update commits (including existing Windows installations), while custom, wrapped, or foreign unit paths are preserved with a warning.
- Runtime pruning now coordinates with the service selection leases and protects versions referenced by `runtime/current`, pending unit reloads, or a service unit's symlink, junction, POSIX launcher script, or Windows `.cmd` shim.
