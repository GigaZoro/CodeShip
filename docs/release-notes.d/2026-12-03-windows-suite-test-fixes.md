## 2026-12-03 — Windows test suite fixes

- Desktop preview session, backend configuration and CLI launcher tests no longer fail on Windows for path-separator or POSIX-only reasons.
- Tests that drive POSIX remote-host shell scripts through Git Bash are skipped on Windows, where they cannot represent a remote host.
