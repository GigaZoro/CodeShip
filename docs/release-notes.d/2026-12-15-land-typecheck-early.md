## 2026-12-15 — Landing typechecks before it queues

- Maintainers: `land` now typechecks each package the branch changes, on the commit about to queue (the rebased one after a rebase), before it queues for a check slot or hands the landing to another machine, and stops with `typecheck-failed` when one fails. A type error from an edit made after the pre-landing typecheck now fails in seconds on the lander's machine instead of in the shared check. A package whose typecheck already passed on the same inputs replays from the task cache. No change to the app.
