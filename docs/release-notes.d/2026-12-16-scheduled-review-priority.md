## 2026-12-16 — Scheduled reviews get the next available seat

- When a scheduled review marked as a drain has to wait, new implementation work leaves it the next free seat on that machine. Memory and live-run limits still apply.
- Automatic implementation starts now respect the machine's seat limit in the default shadow mode, including in projects without a Git repository. Hosts with fewer than two CPU cores or less than 8 GiB of RAM default to zero seats. Set `T3CODE_MACHINE_IMPLEMENTATION_SLOTS` on the server and restart it to change the limit.
- Run history shows when a check found no work, even on a full machine. It also distinguishes a full machine, a reserved seat and failing checks on main from a repository at its concurrency limit.
