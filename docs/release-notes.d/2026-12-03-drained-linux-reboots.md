## 2026-12-03 — Automatic updates reboot Linux servers that need it

- On a Linux server running T3.CodeShip as its background service, the automatic update reboots the machine when the operating system asks for a reboot, once chats have finished, and the machine comes back on the new release with its chats resuming.
- With no release to install, the nightly update time still drains and reboots a machine that needs it, so kernel fixes do not wait for a release.
- Machines without the reboot helper (`/usr/local/sbin/agent-reboot-if-required`) keep restarting only T3.CodeShip.
