## 2026-12-30 — The check for tests that start bash with its own flags passes again

- Maintainers: the check no longer lists tests whose bash accepts those flags on every system. It moved to `scripts/machine-bash-tests.test.ts`, and `vp run check:changed` runs it for every changed code file, so a new flag shows up before it lands.
