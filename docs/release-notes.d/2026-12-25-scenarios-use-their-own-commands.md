## 2026-12-25 — App tests no longer run your own 1Password command

- Maintainers: on a Mac, an app test that brings its own fake `op` command could run the real 1Password one instead, ask you to unlock it, and fail while it waited. App tests now always run their own commands first, whatever your shell profile does.
