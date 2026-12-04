## 2026-12-04 — Forked scope closes name who waits for them

- Maintainers: a source check now fails when a `Scope.close` sits inside a forked fiber without a `scope-close-awaited:` comment naming who waits for it. The live stream budget carries a test that its owner's close waits for a failure-triggered source close.
