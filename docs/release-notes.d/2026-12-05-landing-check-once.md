## 2026-12-05 — Landing does not repeat a check it already passed

- Maintainers: a landing that starts again on the same code against the same `main`, after a Windows rejection, a lost turn or a refused push, now skips the `check:changed` it already passed instead of running it again. No change to the app.
