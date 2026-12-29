## 2026-12-29 — Agents get a fair share of the CPU on busy Linux servers

- On Linux, when CodeShip runs as its background service or as a desktop app that systemd starts, agents now get one-tenth of the CodeShip server's own CPU weight (at least 10) instead of a fixed 10. Where CodeShip runs at a higher weight, that gives agents a larger share of a busy CPU next to other programs. A server you start another way, such as over SSH, still uses 10 or the value already in place.
- Servers of one user share this setting, and a development server no longer lowers it for the main one. If two servers start at the same moment, the lower value can win until one with a higher value starts again. A higher or `idle` weight you set yourself stays.
