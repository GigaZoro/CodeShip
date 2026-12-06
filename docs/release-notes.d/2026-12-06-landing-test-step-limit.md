## 2026-12-06 — Landing test steps use the full landing budget

- Maintainers: every `check:changed` test step (Vitest, React Compiler and `node --test`) now gets the whole test-step budget a landing passes, before its turn as under it, so a few heavy test files on a loaded machine are no longer cut off at 900 seconds. Without a budget or `--timeout`, `node --test` steps now grow by two minutes per file like the Vitest step instead of stopping at 900 seconds. No change to the app.
