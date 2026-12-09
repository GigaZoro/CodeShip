## 2026-12-09 — Tailscale HTTPS routes recover automatically after startup and Tailscale restarts

- When T3.CodeShip starts while Tailscale is stopped, restarting, or temporarily unreachable, it now keeps retrying in the background and adds its Tailscale HTTPS route automatically once Tailscale is back online instead of leaving the machine unreachable until a server restart.
- Missing Tailscale HTTPS routes (after a Serve reset, a restart race, or another server shutting down cleanly) are now restored automatically while routes held by other live servers or apps are still left untouched, and changes in why a route cannot be added are logged.
