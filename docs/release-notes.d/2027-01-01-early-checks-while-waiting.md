## 2027-01-01 — Checks find simple errors while they wait for a slot

- Maintainers: a `check:changed` run or landing that waits for its first check slot now uses the wait to check format, lint and types of what it changed, one step at a time on the whole machine. An error there ends the run within about a minute instead of after the wait. No change to the app.
