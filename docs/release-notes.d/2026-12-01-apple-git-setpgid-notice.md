## 2026-12-01 — Worktree release ignores a harmless macOS git notice

- Releasing a finished worktree no longer stops with "Incomplete Git inspection" on Macs whose Command Line Tools git reports `child setpgid ... Operation not permitted` while still succeeding. Any other git warning still stops the release.
