## 2026-12-01 — Maintenance: ACP Registry tar test no longer times out on macOS

- Maintainers: the ACP Registry tar-archive test now reaches its 1 MiB listing with 1,450 files under long nested paths instead of 5,000, and builds the archive with `COPYFILE_DISABLE=1`. On macOS tar otherwise read Mac metadata for each file, and each extra file cost disk time, which pushed the test past its timeout.
