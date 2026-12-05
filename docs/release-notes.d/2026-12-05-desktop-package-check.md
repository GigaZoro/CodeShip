## 2026-12-05 — Desktop packaging is checked before main

- A change to desktop packaging now builds the unsigned Linux and Windows apps and verifies them against the staged build before it lands, so a packaging mistake no longer first shows up as a failed release (AB#8483).
- Maintainers: a release or preview build without fork Codex metadata no longer fails its Linux command-line archive smoke test on a missing flag.
