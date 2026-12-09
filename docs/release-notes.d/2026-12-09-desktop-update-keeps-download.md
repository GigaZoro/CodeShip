## 2026-12-09 — A newer release no longer strands a downloaded desktop update

- When the desktop app finds a newer release after it has already downloaded one, the earlier download stays installable until the newer one starts downloading. Before, the earlier download was dropped at once, so an automatic or manual install was refused and the machine could stay on an old build.
- A refused desktop install now logs why, with the update state, the downloaded and expected versions and any update action already running.
