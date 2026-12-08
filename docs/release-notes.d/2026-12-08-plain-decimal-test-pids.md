## 2026-12-08 — Plain decimal numbers in spawned Node test fixtures

- Spawned Node test fixtures now write plain decimal PIDs and process priorities via `process.stdout.write` instead of `console.log(number)` or `node -p`, preventing `FORCE_COLOR` ANSI escape codes from breaking numeric parsing on Windows CI.
