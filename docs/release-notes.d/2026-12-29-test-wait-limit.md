## 2026-12-29 — Maintenance: a wait in a test gets 10 seconds everywhere

- Maintainers: `vi.waitFor` and `vi.waitUntil` now wait up to 10 seconds in every test project except `client-runtime`, as `expect.element` already did in the browser tests. Vitest stops them after 1 second and has no setting for it, so on a busy machine tests failed for changes that had nothing to do with them and held up their landing.
