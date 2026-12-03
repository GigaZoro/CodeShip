## 2026-12-03 — Windows server launcher and provider test fixes

- The server's external-launcher, uninstall, service-launcher, user-manager OOM, Claude executable and Kiro provider tests no longer fail on Windows. Tests that need a POSIX shell script, a systemd unit or a macOS bundle now skip there, and the Windows uninstall shim and PowerShell reveal checks run on every host.
