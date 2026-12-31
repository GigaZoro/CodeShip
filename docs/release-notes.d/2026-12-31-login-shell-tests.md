## 2026-12-31 — Git trace tests use the machine's Bash

- Maintainers can now run the Claude and provider Git trace tests through `check:changed` on macOS with the same login-shell behavior as a standalone run. The test selection check also catches new fixtures that depend on Bash's `login_shell` option.
