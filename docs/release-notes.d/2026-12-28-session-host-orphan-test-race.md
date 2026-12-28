## 2026-12-28 — Detached session tests no longer hang on a busy machine

- The test that ends an abandoned agent process no longer races its own connection on a loaded machine, so it cannot hold up an unrelated change for two minutes. The limit for an abandoned process now counts from the moment its server let go of it. A process no server ever connected to still ends after 15 minutes.
- Server tests that wait for a line from a process or a connection now fail at once, with the unfinished text, when that process or connection ends first.
