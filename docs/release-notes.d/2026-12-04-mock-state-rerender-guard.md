## 2026-12-04 — Browser tests can no longer pass by rerendering nothing

- Maintainers: web browser tests get `mockState()` for mocked-hook state a memoized child reads, and `screen.rerender` refuses an element with the same type and shallow-equal props, which the React Compiler turns into a no-op.
