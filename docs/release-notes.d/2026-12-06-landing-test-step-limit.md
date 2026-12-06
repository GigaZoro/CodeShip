## 2026-12-06 — Landings no longer time out heavy test steps

- Maintainers: every `check:changed` test step (Vitest and `node --test`) now gets the whole test-step budget a landing passes, before its turn as under it, so a few heavy test files on a loaded machine no longer fail a landing with no failing test. Without a budget or `--timeout`, `node --test` steps now grow by two minutes per file like the Vitest step instead of stopping at 900 seconds. No change to the app.
