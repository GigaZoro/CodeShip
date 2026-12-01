## 2026-12-01 — Remote landings survive a dropped SSH connection

- Maintainers: a landing offloaded to another machine (`land --remote`) now runs detached there, so a dropped SSH connection or a sleeping laptop no longer kills it hours into its checks or its wait for the turn. The lander reconnects and picks up the output where it stopped, and stopping the lander stops the remote run. It reports `remote-disconnected` only when it cannot reach the run again for about a quarter of an hour.
- Maintainers: the remote probe reports the checkout's folder as it is on disk, so `~/Projects/CodeShip` is found under its real name on case-insensitive volumes.
