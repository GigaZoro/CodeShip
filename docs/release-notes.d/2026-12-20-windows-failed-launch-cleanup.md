## 2026-12-20 — Windows: a command that never got a host no longer keeps retrying cleanup

- On Windows, when a `t3_command_run` command could not start at all, for example because AppLocker or WDAC blocks CodeShip's process host, CodeShip no longer retries cleanup for that command every second for as long as it runs. This covers commands started after the update. After a restart, CodeShip stops a command host only when the host's own command line shows it was started for that command; another process that merely mentions the command no longer counts.
