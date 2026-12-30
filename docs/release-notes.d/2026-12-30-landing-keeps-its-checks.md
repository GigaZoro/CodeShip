## 2026-12-30 — Maintenance: a landing keeps the checks it already passed

- Maintainers: landings retry stalled reads of `origin` from the first fetch through the final check of main, and so does the push of the upstream sync. The pre-push hook also retries failed lease reads.
- Maintainers: a Windows pass is kept for the same code and the same `main`, so a landing that is tried again does not ask Windows a second time.
- Maintainers: a landing that changes the landing scripts is checked early too, like any other. Landing reports count each early check that started and show how many candidates were skipped for each reason.
- Maintainers: a landing or `vp run check:changed` started on another Node version goes on with the pinned one, or stops at once with both versions and the command to use.
- Maintainers: a checkout in this repository's GitHub workflows whose transfer goes silent is tried again after a minute. One such checkout held a Windows check for 52 minutes.
- Maintainers: the Windows check before a push now sees the same Git refs as the one after it, so a test that reads the checkout's history fails before the push and not on `main`.
- Maintainers: the size and time limits of Git calls have their own file, so an edit to the landing's history helpers no longer runs tests of the web app, the server and other packages that only use the limits.
- Maintainers: agents now allow up to twelve hours for change checks and upstream sync suites to account for sequential test steps and slot waits.
