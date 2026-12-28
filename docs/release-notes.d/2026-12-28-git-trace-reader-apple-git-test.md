## 2026-12-28 — Git trace reader test accepts Apple Git 2.50

- Fixed a test failure in the Git trace reader on macOS with Apple Git 2.50, where the binary's `files-backend $GIT_COMMONDIR` description string was flagged as an unrecognized environment variable. `GIT_COMMON_DIR` remains guarded.
