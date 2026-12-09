## 2026-12-09 — Tailscale Serve self-repair now recovers after startup failures and missing routes

- When T3.CodeShip starts while Tailscale is stopped, restarting, or temporarily unreachable, the server's 30-second Tailscale Serve self-repair loop now stays active instead of shutting down permanently, automatically registering the configured Serve route once Tailscale comes back online.
- The 30-second self-repair loop now restores missing root routes (`none`) in addition to dead-port routes (`dead`)—recovering from clean Serve resets, previous-server shutdown races, or another server exiting cleanly—while continuing to leave routes held by live servers or other apps untouched.
