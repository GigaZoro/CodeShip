## 2026-12-01 — Remote landings survive a sleeping Mac

- Maintainers: a landing offloaded over SSH now runs detached on its host, so closing a Mac's lid no longer kills it with the dropped session. The lander reattaches from where the log left off once the network is back, and gives up only after 30 minutes awake without reaching the host. Stopping the lander still stops the remote run.
