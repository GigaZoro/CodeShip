## 2026-12-16 — Timed-out commands report after they stop and leave nothing running

- A background command that runs past its time limit is now reported once it has actually stopped, with what it printed while stopping and whether it ended on its own or had to be killed. Before, the report came first and said cleanup was still pending.
- Stopping a command now also ends processes it started outside its process group, such as detached children that ignore the stop signal, when no systemd scope tracks the command. Anything still running is named in the result, and CodeShip keeps trying to stop it.
