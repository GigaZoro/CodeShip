## 2026-12-29 — Maintenance: a wait in a test gets 10 seconds everywhere

- Maintainers: `vi.waitFor` and `vi.waitUntil` now wait up to 10 seconds in every test project except `client-runtime`, as `expect.element` already did in the browser tests. Vitest stops them after 1 second and has no setting for it, so on a busy machine tests failed for changes that had nothing to do with them and held up their landing.
- Maintainers: browser tests started from the repository root and from `apps/web` can run at the same time. Both write their bundled packages to one folder, but under different file names, so the later run took away files the other was still loading and its tests failed with HTTP 504.
