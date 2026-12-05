## 2026-12-06 — `t3 browser setup` also allows the Codex CLI sandbox

- On Ubuntu 23.10 and later, `sudo t3 browser setup` now also installs an AppArmor profile for the bubblewrap that the npm Codex CLI bundles. Without it, Codex threads in a sandboxed mode could not run shell commands on such hosts (`bwrap: loopback: Failed RTM_NEWADDR`).
