## 2026-12-03 — Clearer landing failures and reliable checkpoint restores

- Landing diagnostics retain the failing test file and case for selected Vitest and Node.js tests.
- Rewinding a checkpoint after storage cleanup no longer races the background Git index refresh when recreating its worktrees.
