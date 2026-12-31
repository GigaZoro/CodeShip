## 2026-12-31 — Check-changed manifest parsing and shared knip passes

- Maintainers: `vp run check:changed --suites` now decodes each package's `package.json` `scripts.test` field instead of scanning for a `"test":` substring, and `vp run knip:check`, `check:changed`, and `vite.config.ts` share one structured knip pass list (`KNIP_CHECK_PASSES`). No change to the app.
