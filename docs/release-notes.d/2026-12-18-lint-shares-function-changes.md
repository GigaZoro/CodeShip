## 2026-12-18 — Faster lint for objects changed inside functions

- Lint rules that read an options object no longer slow down quadratically when a file changes that object inside many functions and passes it to many tests.
