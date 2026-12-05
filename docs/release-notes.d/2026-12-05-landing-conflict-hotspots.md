## 2026-12-05 — Landing changes conflict less and catch unformatted files early

- Maintainers: `land` now stops with `format-failed` before it queues when a file the branch changes is not formatted, which a conflict resolved by hand often leaves. The landing docs and tests are split into smaller pieces so two landing changes collide less often. No change to the app.
