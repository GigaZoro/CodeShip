## 2026-12-01 — Provider update tests skip POSIX-only installs on Windows

- For people who work on T3.CodeShip: five provider update tests that build POSIX-style npm, pnpm and Yarn installs no longer run on Windows hosts that can create symlinks, where they always failed and blocked landings whose changes selected them.
