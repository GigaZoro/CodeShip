## 2026-12-30 — Checks show test failures as soon as a group fails

- Maintainers: `check:changed` runs the change’s own tests first in each package and prints failed attempts while the other tests continue.
- Checks report progress every minute and list the slowest groups that ran. Windows reports edited tests left to another job.
