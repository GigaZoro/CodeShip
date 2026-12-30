## 2026-12-30 — Maintenance: landing checks and recovery

- Maintainers: a local error while checking main now names the affected remote run and host and warns that it may still push. Landing again resumes that run.
- Maintainers: when main takes a conflicting change, the landing stops its early checks and names the files to resolve.
