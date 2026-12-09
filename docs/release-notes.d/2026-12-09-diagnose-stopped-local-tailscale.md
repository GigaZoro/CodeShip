## 2026-12-09 — Surface stopped local Tailscale when a Tailscale-only machine appears offline

- When a saved machine connects only over Tailscale and local desktop Tailscale is stopped, signed out, or not installed, CodeShip now blames this device's Tailscale status instead of reporting the remote machine as plain Offline.
- Connection diagnostics in Settings > Connections and the chat offline banner now point to starting, signing in to, or installing Tailscale on this device, and the sidebar, Machines popover, and Machines table show the local Tailscale state directly.
- On web and mobile clients where local Tailscale cannot be probed, connection diagnostics for failed Tailscale-only routes now suggest checking Tailscale on this device first.
