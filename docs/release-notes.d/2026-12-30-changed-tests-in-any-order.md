## 2026-12-30 — Tests that only pass in their own order are found before they land

- Nothing changes in the app.
- Maintainers: `vp run check:changed` runs each changed Vitest file a second time with its tests in random order, and prints the command that repeats an order that fails. A suite that has to keep its order says why with `// fixed order: <why>`. Thirteen test files that needed their order no longer do. See “Test order” in `docs/internals/15_testing.md`.
- Maintainers: in a browser test, `screen` now finds only what the test rendered into it. Look for menus, dialogs, popovers and toasts with `page`: they are drawn outside it and were found there only by chance.
