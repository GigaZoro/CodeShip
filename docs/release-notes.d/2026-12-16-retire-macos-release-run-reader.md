## 2026-12-16 — Unused macOS release run reader removed

- Removed `.github/scripts/release-macos-run.cjs`, which reported the macOS build a Release (fork) run started. Its only caller was the weekly dependency upgrade task, which has been retired. Releases themselves are unchanged.
