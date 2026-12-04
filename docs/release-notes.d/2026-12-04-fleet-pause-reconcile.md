## 2026-12-04 — Fleet pauses reach machines that were offline

- A fleet-wide scheduled-task pause is now saved per machine, so a machine that was offline when it was requested receives it on reconnect, before any of its schedules launch.
- The pause covers local-only scheduled tasks, leaves exempt machines untouched, and reports each machine as pending or verified; a machine counts as verified only after it reports that none of its scheduled tasks are on.
- Resuming turns back on only the tasks the pause turned off.
