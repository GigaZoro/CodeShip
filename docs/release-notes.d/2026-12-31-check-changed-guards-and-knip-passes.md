## 2026-12-31 — Check-changed manifest parsing, shared knip passes, and landing load guard

- Maintainers: `vp run check:changed --suites` now decodes each package's `package.json` `scripts.test` field instead of scanning for a `"test":` substring, `vp run knip:check` and `check:changed` share one structured knip pass list with `vite.config.ts`, and a `node --test` guard verifies that `.github/scripts/landing-turn.cjs` and every TypeScript module loaded via `require()` from `.github/scripts/` load cleanly on the pinned Node runtime. No change to the app.
