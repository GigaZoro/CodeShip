## 2026-12-30 — Maintenance: a landing keeps the checks it already passed

- Maintainers: one failed read of `origin` while a landing holds its turn no longer throws away its passed checks. The landing tries again for up to ten minutes, as it already did while it waited.
- Maintainers: a Windows pass is kept for the same code and the same `main`, so a landing that is tried again does not ask Windows a second time.
- Maintainers: a landing that changes the landing scripts is checked early too, like any other. When an early check never starts, the landing's record says why.
- Maintainers: a landing or `vp run check:changed` started on another Node version goes on with the pinned one, or stops at once with both versions and the command to use.
- Maintainers: a checkout in this repository's GitHub workflows whose transfer goes silent is tried again after a minute. One such checkout held a Windows check for 52 minutes.
- Maintainers: the Windows check before a push now sees the same Git refs as the one after it, so a test that reads the checkout's history fails before the push and not on `main`.
- Maintainers: the size and time limits of Git calls have their own file, so an edit to the landing's history helpers no longer runs tests of the web app, the server and other packages that only use the limits.
- Maintainers: the instructions agents follow now give `vp run check:changed` a time limit it can finish in, so a caller no longer stops a check that is still waiting for a slot.
