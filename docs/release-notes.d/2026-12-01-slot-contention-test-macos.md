## 2026-12-01 — Maintenance: the slot-contention test now runs on macOS

- Maintainers: the `SQLITE_NOTADB` slot test in `scripts/check-changed.test.ts` matched the slot by its unresolved temp path, which never equals the resolved path macOS reports, so it injected no failure there.
