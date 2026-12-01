## 2026-12-01 — Maintenance: the render budget check passes on macOS

- Maintainers: the app render scenarios open the diff panel with the same shortcut the app binds (Cmd+D on macOS, Ctrl+D elsewhere), so `node scripts/render-metrics.ts check` and `vp run check:changed` no longer time out on a Mac.
