## 2026-12-19 — Windows: a command host that starts late after a restart is stopped

- On Windows, if CodeShip restarted while a `t3_command_run` command was still launching, and the command's host process started after CodeShip had already reported the command as never started, that host could keep running. CodeShip now keeps watching such a launch and stops its job. It stops the job only when the job's member is the host started for that command.
