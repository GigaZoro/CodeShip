## 2026-12-18 — Faster lint for objects changed inside functions

- Lint rules that read an options object no longer slow down quadratically when a file changes that object inside many functions and passes it to many tests.
- `vp run check:changed` lints every file, not only the changed ones, when a change touches the lint config, the repository's own lint rules or the linter's version, so a new rule cannot land while it flags a file the change never touched.
- Evals that start a Codex app-server stop it within a second of a timeout, even when it ignores the first request to exit.
