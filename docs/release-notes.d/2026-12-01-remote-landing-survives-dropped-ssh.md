## 2026-12-01 — Remote landings survive a dropped SSH session

- Maintainers: a landing offloaded over SSH now runs detached on the host, and the lander reconnects to it after its laptop sleeps or changes network instead of discarding hours of checks as `remote-disconnected`.
- Monitoring: the "Waited on helpers" weak point now names the helper each chat waited on longest, so its fix chat starts from the command or delegate that held the chat.
- Maintainers: a landing from a partial clone on older git, such as Apple's 2.39, now fetches the rebase's file versions before it rebases; that step used to fail there.
- Maintainers: the landing tests no longer fail on a machine with under 10 GiB free or on a case-insensitive volume, so `check:changed` passes there.
