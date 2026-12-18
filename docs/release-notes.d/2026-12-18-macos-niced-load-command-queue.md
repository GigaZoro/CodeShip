## 2026-12-18 — Low-priority work on a Mac no longer holds background commands in the queue

- On macOS, a background command an agent runs (`t3_command_run`) no longer waits behind other work that runs at a lower priority (a higher nice value), such as stress tests. macOS counts that work as ordinary CPU use. CodeShip now reads each process's priority and leaves out the CPU time of work that stays at a lower priority than its commands. Work at the same or a higher priority, root processes, processes whose priority or owner changes, and anything it cannot read still hold commands back.
- A command that waited in the queue for memory or CPU now says how long it waited, apart from how long it ran. Its command receipt also records when it was queued.
