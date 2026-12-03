## 2026-12-03 — Clean service stops

- Stopping the Linux service no longer cuts the server's shutdown short: the launcher chain now waits up to 60 s for the server and the unit allows 90 s.
- Finished commands no longer leave their systemd scope running when a background process outlives them.
