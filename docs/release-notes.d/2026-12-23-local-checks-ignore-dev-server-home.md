## 2026-12-23 — Local checks no longer throw away a passing run while a dev server is open

- The check before a push ignores the `.t3` folder, where a running dev server's agents write their own programs. Before, one new file there made it discard tests that had passed.
