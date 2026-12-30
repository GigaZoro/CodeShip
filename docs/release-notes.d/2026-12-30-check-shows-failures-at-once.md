## 2026-12-30 — Checks show test failures as soon as a group fails

- Maintainers: `check:changed` runs the change’s own tests first in each package and names each confirmed failure once while the other tests continue. Full output follows at the end of the step.
- Checks report progress every minute and list the slowest groups that ran. Windows reports edited tests left to another job.
- Cached groups reject Git reads of the checkout and name the command. Tests that need a repository can use a temporary one.
