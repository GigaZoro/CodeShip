## 2026-12-05 — Desktop packaging is checked before main

- A change to desktop packaging now builds the unsigned Linux and Windows apps and verifies them against the staged build before it lands, so a packaging mistake no longer first shows up as a failed release (AB#8483).
