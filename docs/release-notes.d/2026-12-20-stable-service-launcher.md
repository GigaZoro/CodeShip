## 2026-12-20 — Background service units now use the stable launcher path

- Installing or updating the background service now configures systemd, launchd, and Windows Task Scheduler to run `<T3 home>/runtime/current/t3` (`t3.exe` on Windows) instead of a versioned `runtime/versions/<version>/` path, so in-app updates never leave the service unit pointing at an older or pruned version.
- Existing background services whose unit still names a versioned runtime path are migrated to the stable path automatically on startup or after an in-app update commits, while custom non-standard unit paths are preserved with a warning.
- Runtime pruning now protects both the version referenced by `runtime/current` and any version resolved through a service unit's symlink, junction, POSIX launcher script, or Windows `.cmd` shim.
