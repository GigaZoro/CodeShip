## 2026-12-25 — An edit to a labelled field runs the app tests that use it

- Maintainers: the check before landing now also finds a field by a label or heading tied to it (`htmlFor` or `aria-labelledby`), so an edit to that field runs the app tests that use it.
- Maintainers: a new lint rule, `t3code/no-raw-disabled-state`, reports a scenario, or a test in `apps/web/test`, that reads whether a control is disabled from a selector, a property or an attribute. Use `toBeDisabled()` or `toBeEnabled()`, which read both ways the app disables a control. Two scenarios that still read one way now use them.
