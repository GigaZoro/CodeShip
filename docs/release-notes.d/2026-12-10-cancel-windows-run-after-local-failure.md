## 2026-12-10 — A landing whose local check fails cancels its GitHub Windows run

- Maintainers: when the local check before the queue, or the one under the turn, fails, the landing now cancels the `windows-check-fork.yml` run it dispatched instead of only ceasing to wait, so the Windows runners go free for other landings. A run GitHub has not listed yet is looked for up to two minutes. A cancel GitHub refuses is logged and never changes the landing's result; a run that already finished, a push run of `main`, and another lander's run are never cancelled.
