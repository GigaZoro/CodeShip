## 2026-12-30 — The check for tests that start bash with its own flags passes again

- Maintainers: the check asks for no listing of two launches that macOS file tracking cannot break: the process holder tries a bash with those flags before it uses it, and only Linux relaunches an AppImage. Any other launch in their files still needs one. It moved to `scripts/machine-bash-tests.test.ts`, and `vp run check:changed` runs it for every changed code file, so a new flag shows up before it lands.
