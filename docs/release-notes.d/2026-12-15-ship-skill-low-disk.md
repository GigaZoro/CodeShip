## 2026-12-15 — The ship skill says what to do when a landing finds the drive full

- Maintainers: the ship skill now covers the `low-disk` landing result. Free space, then run `land` again directly or come back later through a scheduled task, rather than wrapping it in a waiting script, which hides the landing from CodeShip and keeps the chat from settling. No change to the app.
